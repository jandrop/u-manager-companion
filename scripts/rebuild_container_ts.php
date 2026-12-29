#!/usr/bin/php -q
<?
/* Unraid's rebuild_container plus what only its update_container does: the
 * additional networks, the WireGuard route and, for TailscaleEnabled templates,
 * the ORG_ENTRYPOINT/ORG_CMD the Tailscale hook needs to start the app.
 * Usage: rebuild_container_ts.php <name> [running|stopped]
 * Without a state, the autostart list decides whether it stays running. */
$docroot ??= ($_SERVER['DOCUMENT_ROOT'] ?: '/usr/local/emhttp');
require_once "$docroot/plugins/dynamix.docker.manager/include/DockerClient.php";
$DockerClient = new DockerClient();
$DockerUpdate = new DockerUpdate();
$DockerTemplates = new DockerTemplates();
$start  = array_map(function($row){return strtok($row,' ');},@file('/var/lib/docker/unraid-autostart',FILE_IGNORE_NEW_LINES|FILE_SKIP_EMPTY_LINES) ?: []);
$custom = DockerUtil::custom();
$subnet = DockerUtil::network($custom);
$cpus   = DockerUtil::cpus();
$tmpl   = $DockerTemplates->getUserTemplate($argv[1]);
$xml    = file_get_contents($tmpl);
[$cmd,$name,$repository] = xmlToCommand($tmpl);
$old = $DockerClient->getImageID($repository);
removeContainer($name,false,false);

if (getXmlVal($xml, 'TailscaleEnabled') == 'true') {
    exec('/usr/local/emhttp/plugins/dynamix.docker.manager/scripts/docker create --name ' . escapeshellarg($name) . ' ' . escapeshellarg($repository));
    $containerInfo = $DockerClient->getContainerDetails($name);
    $ts_env  = isset($containerInfo['Config']['Entrypoint']) ? '-e ORG_ENTRYPOINT="' . implode(' ', $containerInfo['Config']['Entrypoint']) . '" ' : '';
    $ts_env .= isset($containerInfo['Config']['Cmd']) ? '-e ORG_CMD="' . implode(' ', $containerInfo['Config']['Cmd']) . '" ' : '';
    $cmd = str_replace('-l net.unraid.docker.managed=dockerman', $ts_env . '-l net.unraid.docker.managed=dockerman', $cmd);
    exec('/usr/local/emhttp/plugins/dynamix.docker.manager/scripts/docker rm ' . escapeshellarg($name));
}

$state = $argv[2] ?? '';
if ($state != 'stopped') $cmd = str_replace('/docker create ','/docker run -d ',$cmd);
$created = execCommand($cmd,false);
// These helpers do not exist in every supported Unraid version.
if ($created && function_exists('connectExtraNetworks') && !connectExtraNetworks($name, getXmlVal($xml, 'ExtraNetworks'), getXmlVal($xml, 'Network'))) {
    echo "Could not connect one or more additional networks\n";
}
if ($state == 'running' && function_exists('addRoute')) addRoute($name);
if (!$state && !in_array($name,$start)) stopContainer($name,false,false);
$DockerClient->flushCaches();
$new = $DockerClient->getImageID($repository);
if ($old && $old != $new) removeImage($old,false);
?>
