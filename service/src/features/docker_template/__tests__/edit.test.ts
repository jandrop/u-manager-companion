import { describe, expect, it, vi } from 'vitest';
import type { AuditLogger } from '../../../audit.js';
import type { DockerClient, DockerContainerInspect } from '../../../platform/docker-client.js';
import type { StreamedProcessRunner } from '../../../platform/process-runner.js';
import { getSnapshot } from '../../../operations/registry.js';
import { editDockerTemplate, type WriteTemplateFile } from '../edit.js';
import type { ReadTemplateFile } from '../read-template.js';

function makeFakeDockerClient(overrides: Partial<DockerClient> = {}): DockerClient {
  return {
    getContainer: vi.fn(() => ({
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      inspect: vi.fn().mockResolvedValue({
        Id: 'abc',
        Name: '/plex',
        Image: 'sha256:xyz',
        State: { Running: true },
        Config: { Image: 'lscr.io/linuxserver/plex' },
      }),
    })),
    getImage: vi.fn(() => ({
      inspect: vi.fn().mockResolvedValue({ RepoDigests: [] }),
      remove: vi.fn().mockResolvedValue(undefined),
    })),
    pull: vi.fn().mockResolvedValue(undefined),
    pruneVolumes: vi.fn().mockResolvedValue(undefined),
    listContainers: vi.fn().mockResolvedValue([]),
    streamContainerStats: vi.fn().mockRejectedValue(new Error('not used in this test')),
    streamContainerEvents: vi.fn().mockRejectedValue(new Error('not used in this test')),
    ...overrides,
  };
}

function makeFakeRebuild(exitCode = 0): StreamedProcessRunner {
  return vi.fn(async (_cmd, _args, onLine) => {
    onLine('Rebuilding plex...');
    return { exitCode };
  });
}

function makeFakeAudit(): AuditLogger {
  return { recordAuditEvent: vi.fn() };
}

/** Default fake reader: no prior template on disk (ENOENT), matching most
 * existing tests' fixtures that don't care about fixedIp preservation. */
function makeFakeReadTemplateFile(): ReadTemplateFile {
  return vi.fn().mockRejectedValue({ code: 'ENOENT' });
}

const baseInput = {
  name: 'plex',
  repository: 'lscr.io/linuxserver/plex',
  configs: [],
};

describe('editDockerTemplate', () => {
  it('returns an operation snapshot immediately with status RUNNING', () => {
    const writeTemplateFile: WriteTemplateFile = vi.fn().mockResolvedValue(undefined);
    const audit = makeFakeAudit();

    const op = editDockerTemplate(baseInput, {
      dockerClient: makeFakeDockerClient(),
      runRebuildContainer: makeFakeRebuild(),
      writeTemplateFile,
      readTemplateFile: makeFakeReadTemplateFile(),
      audit,
      caller: { id: 'u1', name: 'admin' },
    });

    expect(op.status).toBe('RUNNING');
  });

  it('records an audit event synchronously before returning', () => {
    const writeTemplateFile: WriteTemplateFile = vi.fn().mockResolvedValue(undefined);
    const audit = makeFakeAudit();

    editDockerTemplate(baseInput, {
      dockerClient: makeFakeDockerClient(),
      runRebuildContainer: makeFakeRebuild(),
      writeTemplateFile,
      readTemplateFile: makeFakeReadTemplateFile(),
      audit,
      caller: { id: 'u1', name: 'admin' },
    });

    expect(audit.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'docker.templateEdit',
        target: 'plex',
        outcome: 'initiated',
      }),
    );
  });

  it('stops then removes the existing container before rewriting the template', async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    const remove = vi.fn().mockResolvedValue(undefined);
    const dockerClient = makeFakeDockerClient({
      getContainer: vi.fn(() => ({
        start: vi.fn().mockResolvedValue(undefined),
        stop,
        remove,
        inspect: vi.fn().mockResolvedValue({
          Id: 'abc',
          Name: '/plex',
          Image: 'sha256:xyz',
          State: { Running: true },
          Config: { Image: 'lscr.io/linuxserver/plex' },
        }),
      })),
    });
    const writeTemplateFile: WriteTemplateFile = vi.fn().mockResolvedValue(undefined);

    const op = editDockerTemplate(baseInput, {
      dockerClient,
      runRebuildContainer: makeFakeRebuild(),
      writeTemplateFile,
      readTemplateFile: makeFakeReadTemplateFile(),
      audit: makeFakeAudit(),
      caller: { id: 'u1', name: 'admin' },
    });

    await vi.waitFor(() => {
      expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
    });
    expect(stop).toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
    expect(writeTemplateFile).toHaveBeenCalledWith('plex', expect.stringContaining('<Repository>'));
  });

  it('skips the pull when the image already exists locally', async () => {
    const pull = vi.fn();
    const dockerClient = makeFakeDockerClient({
      getImage: vi.fn(() => ({
        inspect: vi.fn().mockResolvedValue({ RepoDigests: ['repo@sha256:already'] }),
        remove: vi.fn().mockResolvedValue(undefined),
      })),
      pull,
    });

    const op = editDockerTemplate(baseInput, {
      dockerClient,
      runRebuildContainer: makeFakeRebuild(),
      writeTemplateFile: vi.fn().mockResolvedValue(undefined),
      readTemplateFile: makeFakeReadTemplateFile(),
      audit: makeFakeAudit(),
      caller: { id: 'u1', name: 'admin' },
    });

    await vi.waitFor(() => {
      expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
    });
    expect(pull).not.toHaveBeenCalled();
  });

  it('pulls when the image is missing locally', async () => {
    const pull = vi.fn().mockResolvedValue(undefined);
    const dockerClient = makeFakeDockerClient({
      getImage: vi.fn(() => ({
        inspect: vi.fn().mockRejectedValue(new Error('no such image')),
        remove: vi.fn().mockResolvedValue(undefined),
      })),
      pull,
    });

    const op = editDockerTemplate(baseInput, {
      dockerClient,
      runRebuildContainer: makeFakeRebuild(),
      writeTemplateFile: vi.fn().mockResolvedValue(undefined),
      readTemplateFile: makeFakeReadTemplateFile(),
      audit: makeFakeAudit(),
      caller: { id: 'u1', name: 'admin' },
    });

    await vi.waitFor(() => {
      expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
    });
    expect(pull).toHaveBeenCalled();
  });

  it('runs the companion rebuild_container script, not Unraid\'s native one', async () => {
    const runRebuildContainer = makeFakeRebuild();

    const op = editDockerTemplate(baseInput, {
      dockerClient: makeFakeDockerClient(),
      runRebuildContainer,
      writeTemplateFile: vi.fn().mockResolvedValue(undefined),
      readTemplateFile: makeFakeReadTemplateFile(),
      audit: makeFakeAudit(),
      caller: { id: 'u1', name: 'admin' },
    });

    await vi.waitFor(() => {
      expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
    });
    expect(runRebuildContainer).toHaveBeenCalledWith(
      '/usr/local/emhttp/plugins/u-manager-companion/rebuild_container_ts.php',
      ['plex', 'running'],
      expect.any(Function),
    );
  });

  it('does not call start() after rebuild -- rebuild_container already leaves the container in the requested state', async () => {
    const start = vi.fn();
    const dockerClient = makeFakeDockerClient({
      getContainer: vi.fn(() => ({
        start,
        stop: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
        inspect: vi.fn().mockResolvedValue({
          Id: 'abc',
          Name: '/plex',
          Image: 'sha256:xyz',
          State: { Running: true },
          Config: { Image: 'lscr.io/linuxserver/plex' },
        }),
      })),
    });

    const op = editDockerTemplate(baseInput, {
      dockerClient,
      runRebuildContainer: makeFakeRebuild(),
      writeTemplateFile: vi.fn().mockResolvedValue(undefined),
      readTemplateFile: makeFakeReadTemplateFile(),
      audit: makeFakeAudit(),
      caller: { id: 'u1', name: 'admin' },
    });

    await vi.waitFor(() => {
      expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
    });
    expect(start).not.toHaveBeenCalled();
  });

  it('treats a stop() 404 (already stopped/removed) as success, not failure', async () => {
    const dockerClient = makeFakeDockerClient({
      getContainer: vi.fn(() => ({
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockRejectedValue({ statusCode: 404 }),
        remove: vi.fn().mockRejectedValue({ statusCode: 404 }),
        inspect: vi.fn().mockResolvedValue({
          Id: 'abc',
          Name: '/plex',
          Image: 'sha256:xyz',
          State: { Running: true },
          Config: { Image: 'lscr.io/linuxserver/plex' },
        }),
      })),
    });

    const op = editDockerTemplate(baseInput, {
      dockerClient,
      runRebuildContainer: makeFakeRebuild(),
      writeTemplateFile: vi.fn().mockResolvedValue(undefined),
      readTemplateFile: makeFakeReadTemplateFile(),
      audit: makeFakeAudit(),
      caller: { id: 'u1', name: 'admin' },
    });

    await vi.waitFor(() => {
      expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
    });
  });

  describe('container state after an edit', () => {
    async function editWith(inspect: () => Promise<unknown>) {
      const events: string[] = [];
      const runRebuildContainer: StreamedProcessRunner = vi.fn(async () => {
        events.push('rebuild');
        return { exitCode: 0 };
      });
      const dockerClient = makeFakeDockerClient({
        getContainer: vi.fn(() => ({
          start: vi.fn(async () => void events.push('start')),
          stop: vi.fn(async () => void events.push('stop')),
          remove: vi.fn(async () => void events.push('remove')),
          inspect: vi.fn(async () => {
            events.push('inspect');
            return (await inspect()) as DockerContainerInspect;
          }),
        })),
      });
      const op = editDockerTemplate(baseInput, {
        dockerClient,
        runRebuildContainer,
        writeTemplateFile: vi.fn().mockResolvedValue(undefined),
        readTemplateFile: makeFakeReadTemplateFile(),
        audit: makeFakeAudit(),
        caller: { id: 'u1', name: 'admin' },
      });
      await vi.waitFor(() => {
        expect(getSnapshot(op.id)?.status).not.toBe('RUNNING');
      });
      return {
        events,
        status: getSnapshot(op.id)?.status,
        rebuildArgs: vi.mocked(runRebuildContainer).mock.calls[0]?.[1],
      };
    }

    it.each([
      { running: true, state: 'running' },
      { running: false, state: 'stopped' },
    ])('rebuilds a $state container as $state', async ({ running, state }) => {
      const result = await editWith(async () => ({ State: { Running: running } }));

      expect(result.status).toBe('SUCCEEDED');
      expect(result.rebuildArgs).toEqual(['plex', state]);
      expect(result.events).toEqual(['inspect', 'stop', 'remove', 'rebuild']);
    });

    it('leaves the state to the autostart list when the container no longer exists', async () => {
      const result = await editWith(() => Promise.reject({ statusCode: 404 }));

      expect(result.status).toBe('SUCCEEDED');
      expect(result.rebuildArgs).toEqual(['plex']);
    });

    it('fails before touching the container when its state cannot be read', async () => {
      const result = await editWith(() => Promise.reject(new Error('socket closed')));

      expect(result.status).toBe('FAILED');
      expect(result.events).toEqual(['inspect']);
    });
  });

  it('keeps the settings the edit form does not manage', async () => {
    const writeTemplateFile = vi.fn<WriteTemplateFile>().mockResolvedValue(undefined);
    const prior = [
      '<?xml version="1.0"?>',
      '<Container version="2">',
      '  <Name>plex</Name>',
      '  <Repository>old/image</Repository>',
      '  <ExtraNetworks>media,proxy</ExtraNetworks>',
      '  <Memory>2g</Memory>',
      '  <TailscaleEnabled>true</TailscaleEnabled>',
      '  <Config Name="Old" Target="OLD" Type="Variable">1</Config>',
      '</Container>',
    ].join('\n');

    const op = editDockerTemplate(baseInput, {
      dockerClient: makeFakeDockerClient(),
      runRebuildContainer: makeFakeRebuild(),
      writeTemplateFile,
      readTemplateFile: vi.fn().mockResolvedValue(prior),
      audit: makeFakeAudit(),
      caller: { id: 'u1', name: 'admin' },
    });

    await vi.waitFor(() => {
      expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
    });
    const written = writeTemplateFile.mock.calls[0]![1];
    expect(written).toContain('<ExtraNetworks>media,proxy</ExtraNetworks>');
    expect(written).toContain('<Memory>2g</Memory>');
    expect(written).toContain('<TailscaleEnabled>true</TailscaleEnabled>');
    expect(written.match(/<Repository>/g)).toHaveLength(1);
    expect(written).not.toContain('old/image');
    expect(written).not.toContain('Name="Old"');
  });

  it('rejects a name mismatch synchronously without any side effect', () => {
    expect(() =>
      editDockerTemplate(
        { ...baseInput, name: 'not valid name!' },
        {
          dockerClient: makeFakeDockerClient(),
          runRebuildContainer: makeFakeRebuild(),
          writeTemplateFile: vi.fn().mockResolvedValue(undefined),
          readTemplateFile: makeFakeReadTemplateFile(),
          audit: makeFakeAudit(),
          caller: { id: 'u1', name: 'admin' },
        },
      ),
    ).toThrow(/Invalid container name/);
  });

  it('transitions to FAILED when rebuild_container exits non-zero', async () => {
    const op = editDockerTemplate(baseInput, {
      dockerClient: makeFakeDockerClient(),
      runRebuildContainer: makeFakeRebuild(1),
      writeTemplateFile: vi.fn().mockResolvedValue(undefined),
      readTemplateFile: makeFakeReadTemplateFile(),
      audit: makeFakeAudit(),
      caller: { id: 'u1', name: 'admin' },
    });

    await vi.waitFor(() => {
      expect(getSnapshot(op.id)?.status).toBe('FAILED');
    });
  });

  describe('fixedIp preserve-on-edit (regression gate)', () => {
    function priorXmlWith(fixedIp: string): string {
      return [
        '<?xml version="1.0"?>',
        '<Container version="2">',
        '  <Name>plex</Name>',
        '  <Repository>lscr.io/linuxserver/plex</Repository>',
        `  <MyIP>${fixedIp}</MyIP>`,
        '</Container>',
        '',
      ].join('\n');
    }

    it('S5: input omitting fixedIp preserves the on-disk value', async () => {
      const writeTemplateFile: WriteTemplateFile = vi.fn().mockResolvedValue(undefined);
      const readTemplateFile: ReadTemplateFile = vi.fn().mockResolvedValue(priorXmlWith('192.168.1.2'));

      const op = editDockerTemplate(baseInput, {
        dockerClient: makeFakeDockerClient(),
        runRebuildContainer: makeFakeRebuild(),
        writeTemplateFile,
        readTemplateFile,
        audit: makeFakeAudit(),
        caller: { id: 'u1', name: 'admin' },
      });

      await vi.waitFor(() => {
        expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
      });
      expect(writeTemplateFile).toHaveBeenCalledWith('plex', expect.stringContaining('<MyIP>192.168.1.2</MyIP>'));
    });

    it('S6: an explicit input fixedIp overrides the on-disk value', async () => {
      const writeTemplateFile: WriteTemplateFile = vi.fn().mockResolvedValue(undefined);
      const readTemplateFile: ReadTemplateFile = vi.fn().mockResolvedValue(priorXmlWith('192.168.1.2'));

      const op = editDockerTemplate(
        { ...baseInput, fixedIp: '10.0.0.9' },
        {
          dockerClient: makeFakeDockerClient(),
          runRebuildContainer: makeFakeRebuild(),
          writeTemplateFile,
          readTemplateFile,
          audit: makeFakeAudit(),
          caller: { id: 'u1', name: 'admin' },
        },
      );

      await vi.waitFor(() => {
        expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
      });
      expect(writeTemplateFile).toHaveBeenCalledWith('plex', expect.stringContaining('<MyIP>10.0.0.9</MyIP>'));
    });

    it('S7: an unreadable (ENOENT) prior template still completes the edit, writing the empty placeholder', async () => {
      const writeTemplateFile: WriteTemplateFile = vi.fn().mockResolvedValue(undefined);
      const readTemplateFile: ReadTemplateFile = vi.fn().mockRejectedValue({ code: 'ENOENT' });

      const op = editDockerTemplate(baseInput, {
        dockerClient: makeFakeDockerClient(),
        runRebuildContainer: makeFakeRebuild(),
        writeTemplateFile,
        readTemplateFile,
        audit: makeFakeAudit(),
        caller: { id: 'u1', name: 'admin' },
      });

      await vi.waitFor(() => {
        expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
      });
      expect(writeTemplateFile).toHaveBeenCalledWith('plex', expect.stringContaining('<MyIP/>'));
    });

    it('S8: a non-ENOENT read failure degrades quietly (edit still succeeds, one progress line logged)', async () => {
      const writeTemplateFile: WriteTemplateFile = vi.fn().mockResolvedValue(undefined);
      const readTemplateFile: ReadTemplateFile = vi.fn().mockRejectedValue({ code: 'EACCES' });

      const op = editDockerTemplate(baseInput, {
        dockerClient: makeFakeDockerClient(),
        runRebuildContainer: makeFakeRebuild(),
        writeTemplateFile,
        readTemplateFile,
        audit: makeFakeAudit(),
        caller: { id: 'u1', name: 'admin' },
      });

      await vi.waitFor(() => {
        expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
      });
      expect(writeTemplateFile).toHaveBeenCalledWith('plex', expect.stringContaining('<MyIP/>'));
      const output = getSnapshot(op.id)?.output ?? [];
      expect(output.some((line) => /fixed ip|MyIP/i.test(line))).toBe(true);
    });

    it('S9: an empty-string input fixedIp behaves as absent, preserving the on-disk value', async () => {
      const writeTemplateFile: WriteTemplateFile = vi.fn().mockResolvedValue(undefined);
      const readTemplateFile: ReadTemplateFile = vi.fn().mockResolvedValue(priorXmlWith('192.168.1.2'));

      const op = editDockerTemplate(
        { ...baseInput, fixedIp: '' },
        {
          dockerClient: makeFakeDockerClient(),
          runRebuildContainer: makeFakeRebuild(),
          writeTemplateFile,
          readTemplateFile,
          audit: makeFakeAudit(),
          caller: { id: 'u1', name: 'admin' },
        },
      );

      await vi.waitFor(() => {
        expect(getSnapshot(op.id)?.status).toBe('SUCCEEDED');
      });
      expect(writeTemplateFile).toHaveBeenCalledWith('plex', expect.stringContaining('<MyIP>192.168.1.2</MyIP>'));
    });
  });
});
