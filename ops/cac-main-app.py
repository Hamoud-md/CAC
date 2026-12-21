#!/usr/bin/env python3
"""Server-installed CAC app-only deployment commands; no migrations or seeds."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import urlopen
import time

LIVE = Path('/home/bouye/apps/cac-main')
PROJECT = 'cac-main'
REPOSITORY = 'Hamoud-md/CAC'
CLOUDINARY_CONFIG = Path('/etc/cac-deploy/cloudinary.yml')
CLOUDINARY_SOURCE = '/etc/cac-deploy/cloudinary-url'
CLOUDINARY_TARGET = '/run/secrets/cac-cloudinary-url'


def call(args, capture=False, env=None):
    result = subprocess.run(args, cwd=LIVE, env=env, text=True,
                            stdout=subprocess.PIPE if capture else None,
                            stderr=subprocess.PIPE if capture else None, check=False)
    if result.returncode:
        # Captured Compose output can contain secrets; never forward it.
        raise RuntimeError(f'{args[0]} failed (exit {result.returncode})')
    return result.stdout if capture else None


def preflight(sha):
    if LIVE.is_symlink() or LIVE.resolve() != LIVE:
        raise RuntimeError('Unexpected CAC directory')
    env = dict(os.environ, CAC_RELEASE_SHA=sha, COMPOSE_PARALLEL_LIMIT='1')
    command = ['docker', 'compose', '--project-name', PROJECT, '--env-file',
               '.env.production', '-f', 'docker-compose.live.yml']
    if CLOUDINARY_CONFIG.is_file():
        if CLOUDINARY_CONFIG.is_symlink() or CLOUDINARY_CONFIG.stat().st_uid != 0:
            raise RuntimeError('Expected a root-owned CAC Cloudinary configuration')
        command.extend(['-f', str(CLOUDINARY_CONFIG)])
    config = json.loads(call(command + ['config', '--format', 'json'], True, env))
    app = config['services']['app']
    url = urlsplit(app['environment']['DATABASE_URL'])
    if (url.hostname, url.path, url.username) != ('db', '/cacmain', 'cacmain'):
        raise RuntimeError('CAC database identity mismatch')
    if app['environment'].get('NODE_ENV') != 'production':
        raise RuntimeError('Production mode is required')
    if app['environment'].get('NEXT_PUBLIC_SERVER_URL') != 'https://cac.yasserai.net':
        raise RuntimeError('CAC URL mismatch')
    if app.get('container_name') != 'cac-main-app' or app['image'] != f'cac-main-app:{sha}':
        raise RuntimeError('CAC application identity mismatch')
    mounts = app.get('volumes', [])
    media = [mount for mount in mounts if mount['target'] == '/app/public/media']
    if len(media) != 1 or media[0]['type'] != 'volume':
        raise RuntimeError('Unexpected application mounts')
    allowed = 2 if CLOUDINARY_CONFIG.is_file() else 1
    if len(mounts) != allowed:
        raise RuntimeError('Unexpected application mounts')
    if allowed == 2:
        cloud = [mount for mount in mounts if mount['target'] == CLOUDINARY_TARGET]
        if (len(cloud) != 1 or cloud[0]['type'] != 'bind' or cloud[0]['source'] != CLOUDINARY_SOURCE
                or not cloud[0].get('read_only') or app['environment'].get('MEDIA_CLOUDINARY_URL_FILE') != CLOUDINARY_TARGET
                or app['environment'].get('MEDIA_CLOUDINARY_NAMESPACE') != 'cac-payload-v1'
                or app['environment'].get('MEDIA_CLOUDINARY_ALLOW_LOCAL') != '0'):
            raise RuntimeError('Unexpected CAC Cloudinary storage configuration')
    volume = config['volumes'][media[0]['source']]['name']
    if volume != 'cac-main_cac_main_media':
        raise RuntimeError('CAC media volume mismatch')
    for name in ['cac-main_cac_main_db_data', 'cac-main_cac_main_media']:
        call(['docker', 'volume', 'inspect', name], True)
    if set(app.get('networks', {})) != {'default', 'traefik-public'}:
        raise RuntimeError('Unexpected CAC application networks')
    for name in ['cac-main_default', 'traefik-public']:
        call(['docker', 'network', 'inspect', name], True)
    ports = app.get('ports', [])
    if len(ports) != 1 or (ports[0].get('host_ip'), str(ports[0].get('published')), ports[0].get('target')) != ('127.0.0.1', '3200', 3000):
        raise RuntimeError('Unexpected CAC port binding')
    # The shared backup program cleans expired failed staging directories. Refuse
    # this release if that could cause cleanup outside the CAC release scope.
    root = Path('/var/backups/bessma/staging')
    if root.exists():
        for item in root.iterdir():
            if item.is_dir() and not item.is_symlink() and (item / 'failure.txt').is_file() and time.time() - item.stat().st_mtime > 172800:
                raise RuntimeError('Shared backup cleanup requires separate review')
    return command, env


def preview(command, env, sha):
    config = json.loads(call(command + ['config', '--format', 'json'], True, env))
    values = config['services']['app']['environment']
    name = f'cac-main-preview-{sha[:12]}'
    path = LIVE / f'.preview-{sha[:12]}.env'
    created = False
    environment_created = False
    try:
        with open(path, 'x', opener=lambda p, flags: os.open(p, flags, 0o600)) as output:
            environment_created = True
            for key, value in values.items():
                if '\n' in str(value) or '\r' in str(value):
                    raise RuntimeError('Multiline preview environment is unsupported')
                output.write(f'{key}={value}\n')
        mount = (f'type=bind,source={CLOUDINARY_SOURCE},target={CLOUDINARY_TARGET},readonly'
                 if values.get('MEDIA_CLOUDINARY_URL_FILE')
                 else 'type=volume,source=cac-main_cac_main_media,target=/app/public/media,readonly')
        call(['docker', 'run', '-d', '--name', name, '--network', 'cac-main_default',
              '--label', 'traefik.enable=false', '--publish', '127.0.0.1:13200:3000',
              '--env-file', str(path), '--mount', mount,
              f'cac-main-app:{sha}'], True)
        created = True
        routes = ['/en', '/fr', '/ar', '/images/cac-logo-original.png', '/admin']
        for route in routes:
            for attempt in range(30):
                try:
                    with urlopen('http://127.0.0.1:13200' + route, timeout=10) as response:
                        body = response.read()
                        if response.status == 200 and body:
                            if route in {'/en', '/fr', '/ar'}:
                                for link in re.findall(r'href="(/(?:en|fr|ar)/projets/[^"?#]+)"', body.decode(errors='replace')):
                                    if link not in routes:
                                        routes.append(link)
                            break
                except Exception:
                    pass
                time.sleep(2)
            else:
                raise RuntimeError(f'CAC preview failed for {route}; live app not switched')
        if values.get('MEDIA_CLOUDINARY_URL_FILE'):
            query = urlencode({'where[mimeType][contains]': 'image', 'limit': '1'})
            with urlopen('http://127.0.0.1:13200/api/media?' + query, timeout=15) as response:
                docs = json.load(response)['docs']
            filename = docs[0]['filename'] if docs else None
            if not filename or '/' in filename or '\\' in filename:
                raise RuntimeError('CAC preview could not select a Cloudinary canary')
            with urlopen('http://127.0.0.1:13200/api/media/file/' + quote(filename), timeout=15) as response:
                if response.status != 200 or not response.headers.get_content_type().startswith('image/') or not response.read(1):
                    raise RuntimeError('CAC preview did not serve a Cloudinary image with no media volume')
        print('CAC preview passed: FR/EN/AR, linked projects, original logo, admin, and configured image storage')
    finally:
        if created:
            call(['docker', 'rm', '-f', name], True)
        if environment_created:
            path.unlink(missing_ok=True)


def wait_healthy(sha):
    for attempt in range(45):
        container = json.loads(call(['docker', 'inspect', 'cac-main-app'], True))[0]
        if container['Config']['Image'] != f'cac-main-app:{sha}':
            raise RuntimeError('Live CAC image does not match the release')
        state = container['State']
        if state.get('Health', {}).get('Status') == 'healthy':
            return
        if state['Status'] != 'running' or state.get('Health', {}).get('Status') == 'unhealthy':
            raise RuntimeError('Live CAC app is not healthy')
        time.sleep(2)
    raise RuntimeError('Live CAC health check timed out')


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in {'preflight', 'deploy', 'rollback'}:
        raise RuntimeError('Expected preflight, deploy or rollback')
    manifest = json.loads((Path.cwd() / '.bessma-release.json').read_text())
    sha = manifest.get('sha', '')
    if manifest.get('repository') != REPOSITORY or not re.fullmatch('[0-9a-f]{40}', sha):
        raise RuntimeError('Invalid CAC release identity')
    command, env = preflight(sha)
    mode = sys.argv[1]
    if mode == 'preflight':
        print('CAC target, storage and production environment verified')
        return
    if Path.cwd().resolve() != LIVE:
        raise RuntimeError('Unexpected deployment working directory')
    if mode == 'deploy':
        call(command + ['build', 'app'], env=env)
    else:
        call(['docker', 'image', 'inspect', f'cac-main-app:{sha}'], True)
    if mode == 'deploy' or CLOUDINARY_CONFIG.is_file():
        preview(command, env, sha)
    call(command + ['up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'app'], env=env)
    wait_healthy(sha)
    print(f'CAC app-only {mode}: {sha}')


if __name__ == '__main__':
    main()
