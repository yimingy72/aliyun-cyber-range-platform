"""Verify a published range environment against an isolated PostgreSQL and cloud substitute."""

import argparse
from pathlib import Path
from secrets import token_hex
import subprocess
import tempfile
import time


def verify(image: str) -> int:
    scripts = Path(__file__).resolve().parent
    container = f'learner-range-isolated-{token_hex(4)}'
    database = 'learner_frozen_range_test'
    password = token_hex(24)
    subprocess.run(['docker', 'image', 'inspect', image], check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory(prefix=container) as scratch:
        postgres_env = Path(scratch) / 'postgres.env'
        api_env = Path(scratch) / 'api.env'
        postgres_env.touch(mode=0o600)
        api_env.touch(mode=0o600)
        postgres_env.write_text(f'POSTGRES_PASSWORD={password}\nPOSTGRES_DB={database}\n')
        api_env.write_text(
            f'DATABASE_URL=postgresql://postgres:{password}@127.0.0.1:5432/{database}\n'
            'NODE_ENV=test\n'
            'RANGE_PROVISIONER_MODE=opentofu\n'
            'TEACHING_FIXTURE_REPLACE_TOFU=1\n'
            'TEACHING_FIXTURE_STATE=/state\n'
            'TEACHING_FIXTURE_REGION=cn-hangzhou\n'
            'TEACHING_FIXTURE_KEY=isolated-range-0001\n'
            'TEACHING_FIXTURE_LOCAL_HOSTS=127.0.0.1,localhost\n'
        )
        subprocess.run([
            'docker', 'run', '--rm', '--pull=never', '--name', container, '--network', 'none',
            '--env-file', str(postgres_env), '--tmpfs', '/var/lib/postgresql/data', '-d', 'postgres:16-alpine',
        ], check=True, stdout=subprocess.DEVNULL)
        try:
            for _ in range(80):
                health = subprocess.run(
                    ['docker', 'exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', database],
                    capture_output=True,
                )
                if health.returncode == 0:
                    break
                time.sleep(0.25)
            else:
                raise RuntimeError('The isolated PostgreSQL container did not become ready')

            result = subprocess.run([
                'docker', 'run', '--rm', '--pull=never', '--network', f'container:{container}',
                '--env-file', str(api_env), '-v', f'{scripts}:/qa:ro', '--tmpfs', '/state:rw,mode=1777',
                '--entrypoint', 'sh', image, '-ec',
                'pnpm --filter @aliyun-cyber-range/database exec prisma migrate deploy >/dev/null && '
                'node --require /qa/cloud.cjs /qa/probe.cjs',
            ], capture_output=True, text=True)
            print((result.stdout + result.stderr).replace(password, '[test]'), end='')
            return result.returncode
        finally:
            subprocess.run(['docker', 'stop', container], capture_output=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image', help='locally built API image with compiled application and database migrations')
    raise SystemExit(verify(parser.parse_args().image))
