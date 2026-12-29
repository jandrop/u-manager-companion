/**
 * updateDockerTemplate (streaming edit).
 *
 * Stops the existing container, removes it, overwrites my-<Name>.xml,
 * pulls ONLY if the image is missing locally (never a stealth update --
 * `updateContainerStream` is the unconditional-pull mutation), then
 * rebuilds via rebuild_container in the container's previous
 * running/stopped state. Template settings the input does not cover are
 * carried over from the saved template.
 *
 * There is no cosmetic log-line rendering of the equivalent `docker run`
 * command here (see edit.test.ts's module doc) -- it has no functional
 * effect on the edit outcome and would mean shelling out to `php -r`,
 * which this service avoids entirely.
 *
 * input.name MUST match the existing container name -- rename is not
 * supported in this mutation.
 */
import {
  appendLine,
  createOperation,
  failOperation,
  succeedOperation,
  type OperationSnapshot,
} from '../../operations/registry.js';
import type { AuditCaller, AuditLogger } from '../../audit.js';
import { isDockerApiError, type DockerClient } from '../../platform/docker-client.js';
import type { StreamedProcessRunner } from '../../platform/process-runner.js';
import { buildTemplateXml, parseTemplateXml, readUnmanagedElements, sanitiseContainerName, type DockerTemplateXmlInput } from './xml.js';
import { DOCKER_INSTALL_CHANNEL_PREFIX, REBUILD_CONTAINER_CLI, TEMPLATES_USER_DIR } from './install.js';
import type { DockerInstallSubject } from './install.js';
import { isEnoent, type ReadTemplateFile } from './read-template.js';

export type DockerTemplateEditInput = DockerTemplateXmlInput & { readonly name: string };

/** Same injectable writer contract as install.ts -- shared so server.ts
 * wires ONE real implementation for both mutations. */
export type WriteTemplateFile = (name: string, xmlContent: string) => Promise<void>;

export interface EditDockerTemplateDeps {
  readonly dockerClient: DockerClient;
  readonly runRebuildContainer: StreamedProcessRunner;
  readonly writeTemplateFile: WriteTemplateFile;
  readonly readTemplateFile: ReadTemplateFile;
  readonly audit: AuditLogger;
  readonly caller: AuditCaller;
}

function templatePath(name: string): string {
  return `${TEMPLATES_USER_DIR}/my-${name}.xml`;
}

/** Undefined when the container no longer exists. */
async function readRunning(name: string, dockerClient: DockerClient): Promise<boolean | undefined> {
  try {
    return (await dockerClient.getContainer(name).inspect()).State.Running;
  } catch (error) {
    if (isDockerApiError(error) && error.statusCode === 404) return undefined;
    throw error;
  }
}

async function stopContainer(
  operationId: string,
  name: string,
  dockerClient: DockerClient,
): Promise<void> {
  appendLine(operationId, `Stopping container: ${name}`);
  try {
    await dockerClient.getContainer(name).stop();
    appendLine(operationId, `Successfully stopped container '${name}'`);
  } catch (error) {
    if (isDockerApiError(error) && (error.statusCode === 304 || error.statusCode === 404)) {
      appendLine(operationId, `Container '${name}' already stopped`);
      return;
    }
    throw error;
  }
}

async function removeContainer(
  operationId: string,
  name: string,
  dockerClient: DockerClient,
): Promise<void> {
  appendLine(operationId, `Removing container: ${name}`);
  try {
    await dockerClient.getContainer(name).remove({ force: false, v: false });
    appendLine(operationId, `Successfully removed container '${name}'`);
  } catch (error) {
    if (isDockerApiError(error) && error.statusCode === 404) {
      appendLine(operationId, `Container '${name}' already removed`);
      return;
    }
    throw error;
  }
}

/** Pulls only when the image is NOT already present locally -- matches
 * Unraid's own Apply path so Edit never turns into a stealth update. */
async function pullImageIfMissing(
  operationId: string,
  repository: string,
  dockerClient: DockerClient,
): Promise<void> {
  if (!repository) return;
  try {
    await dockerClient.getImage(repository).inspect();
    return; // already present locally.
  } catch {
    // fall through to pull.
  }
  appendLine(operationId, `Pulling image ${repository}`);
  await dockerClient.pull(repository, (event) => {
    if (event.error) {
      appendLine(operationId, `Error: ${event.error}`);
      return;
    }
    if (!event.status) return;
    const layer = event.id ? `IMAGE ID [${event.id}]: ` : '';
    appendLine(operationId, `${layer}${event.status}`);
  });
}

async function rebuildContainer(
  operationId: string,
  name: string,
  running: boolean | undefined,
  runRebuildContainer: StreamedProcessRunner,
): Promise<void> {
  const state = running === undefined ? [] : [running ? 'running' : 'stopped'];
  const result = await runRebuildContainer(
    REBUILD_CONTAINER_CLI,
    [encodeURIComponent(name), ...state],
    (line) => appendLine(operationId, line),
  );
  if (result.exitCode !== 0) {
    throw new Error(`rebuild_container exited with code ${result.exitCode}`);
  }
}

/** Empty when there is no saved template. Never throws -- by the time this
 * runs the container has already been stopped and removed, so a read failure
 * must degrade to "treat as absent" rather than fail the whole edit. */
async function readPriorTemplate(
  operationId: string,
  name: string,
  deps: EditDockerTemplateDeps,
): Promise<string> {
  try {
    return await deps.readTemplateFile(templatePath(name));
  } catch (error) {
    if (!isEnoent(error)) {
      appendLine(operationId, `Could not read the saved template for '${name}' -- its fixed IP and extra settings are lost`);
    }
    return '';
  }
}

async function runUpdate(
  operationId: string,
  input: DockerTemplateEditInput,
  name: string,
  deps: EditDockerTemplateDeps,
): Promise<void> {
  const running = await readRunning(name, deps.dockerClient);
  await stopContainer(operationId, name, deps.dockerClient);
  await removeContainer(operationId, name, deps.dockerClient);

  const priorXml = await readPriorTemplate(operationId, name, deps);
  const effectiveFixedIp = input.fixedIp || parseTemplateXml(priorXml).fixedIp || undefined;
  const xml = buildTemplateXml(
    effectiveFixedIp ? { ...input, fixedIp: effectiveFixedIp } : input,
    name,
    readUnmanagedElements(priorXml),
  );
  await deps.writeTemplateFile(name, xml);
  appendLine(operationId, `Wrote template ${templatePath(name)}`);

  await pullImageIfMissing(operationId, input.repository, deps.dockerClient);
  await rebuildContainer(operationId, name, running, deps.runRebuildContainer);
  succeedOperation(operationId);
}

/**
 * Starts an async edit of an existing Docker container. Returns the
 * operation snapshot immediately (status=RUNNING); throws synchronously
 * (before any audit record or side effect) if the name fails sanitisation.
 */
export function editDockerTemplate(
  input: DockerTemplateEditInput,
  deps: EditDockerTemplateDeps,
): OperationSnapshot<DockerInstallSubject> {
  const containerName = sanitiseContainerName(input.name);

  const operation = createOperation<DockerInstallSubject>(DOCKER_INSTALL_CHANNEL_PREFIX, {
    containerName,
    repository: input.repository,
  });

  deps.audit.recordAuditEvent({
    action: 'docker.templateEdit',
    caller: deps.caller,
    target: containerName,
    outcome: 'initiated',
  });

  runUpdate(operation.id, input, containerName, deps).catch((error: unknown) => {
    failOperation(operation.id, error);
  });

  return operation;
}
