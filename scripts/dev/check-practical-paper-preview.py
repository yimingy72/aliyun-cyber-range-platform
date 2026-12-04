import argparse
import asyncio
import json
import os
import re
import secrets
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import urlopen
from urllib.error import HTTPError, URLError

from playwright.async_api import async_playwright, expect


ROOT = Path(__file__).resolve().parents[2]
WEB = 'http://127.0.0.1:13521'
API = 'http://127.0.0.1:13501'
LOGIN = 'http://127.0.0.1:13580'


def docker(*args, **kwargs):
    return subprocess.run(['docker', *args], check=True, **kwargs)


def inspect(container):
    return json.loads(docker('inspect', container, capture_output=True).stdout)[0]


@contextmanager
def isolated_api(image, run_id):
    source = inspect('r12-api')
    settings = dict(value.split('=', 1) for value in source['Config']['Env'])
    database = urlsplit(settings['DATABASE_URL']).path.lstrip('/')
    postgres = f'paper-check-pg-{run_id}'
    api = f'paper-check-api-{run_id}'
    password = secrets.token_hex(24)
    network = 'm03-final-validation'
    with tempfile.TemporaryDirectory() as temp:
        envfile = Path(temp) / 'verify.env'
        envfile.touch(mode=0o600)
        envfile.write_text(f'POSTGRES_DB=verify\nPOSTGRES_PASSWORD={password}\n')
        try:
            docker('run', '-d', '--name', postgres, '--network', network, '--env-file', str(envfile),
                   '--tmpfs', '/var/lib/postgresql/data', 'postgres:16-alpine', stdout=subprocess.DEVNULL)
            for _ in range(40):
                ready = subprocess.run(['docker', 'exec', postgres, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], capture_output=True)
                if ready.returncode == 0:
                    break
                time.sleep(.5)
            with subprocess.Popen(['docker', 'exec', 'r12-postgres', 'sh', '-c',
                                   'exec pg_dump -U "$POSTGRES_USER" --no-owner --no-privileges "$1"', 'sh', database],
                                  stdout=subprocess.PIPE) as dump:
                docker('exec', '-i', postgres, 'psql', '-Xq', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', 'verify',
                       stdin=dump.stdout, stdout=subprocess.DEVNULL)
                if dump.wait():
                    raise RuntimeError('无法复制本地预览数据。')
            config = {key: value for key, value in settings.items()
                      if key in ('PLATFORM_AUTH_MODE', 'PLATFORM_RBAC_MODE', 'IDENTITY_CREDENTIAL_ENCRYPTION_KEY')
                      or key.startswith(('OIDC_', 'KEYCLOAK_'))}
            config.update(DATABASE_URL=f'postgresql://postgres:{password}@{postgres}:5432/verify',
                          NODE_ENV='production', API_PORT='3001', BILLING_SYNC_ENABLED='false',
                          TEACHING_ATTACHMENT_STORAGE='local-preview', TEACHING_ATTACHMENT_ENVIRONMENT='local-preview',
                          TEACHING_ATTACHMENT_LOCAL_ROOT='/isolated-files')
            envfile.write_text(''.join(f'{key}={value}\n' for key, value in config.items()))
            docker('create', '--name', api, '--network', 'bridge', '-p', '127.0.0.1::3001', '--env-file', str(envfile),
                   '--tmpfs', '/isolated-files', '--entrypoint', 'sh', image or source['Image'], '-c',
                   'cd /app/packages/database && pnpm exec prisma migrate deploy >/dev/null && exec node /app/apps/api/dist/apps/api/src/main.js',
                   stdout=subprocess.DEVNULL)
            docker('network', 'connect', network, api)
            docker('start', api, stdout=subprocess.DEVNULL)
            ports = inspect(api)['NetworkSettings']['Ports'].get('3001/tcp')
            if not ports:
                raise RuntimeError('隔离 API 未分配监听端口。')
            port = ports[0]['HostPort']
            url = f'http://127.0.0.1:{port}'
            for _ in range(120):
                try:
                    urlopen(url + '/admin/teaching/theory/questions', timeout=1)
                except HTTPError as error:
                    if error.code == 401:
                        break
                    raise
                except (TimeoutError, URLError, ConnectionError):
                    time.sleep(.5)
            else:
                raise RuntimeError('隔离 API 未就绪。')
            yield url
        finally:
            subprocess.run(['docker', 'rm', '-fv', api, postgres], capture_output=True)


async def login(page):
    credentials = ROOT / '.tmp/r12-20261116/browser-fixtures.env'
    password = os.environ.get('PREVIEW_TEACHER_PASSWORD')
    if not password:
        password = next(line.split('=', 1)[1] for line in credentials.read_text().splitlines()
                        if line.startswith('R01_STAFF_PASSWORD='))
    await page.goto(WEB + '/admin/login')
    await page.locator('#password').wait_for()
    if not page.url.startswith(LOGIN + '/'):
        raise RuntimeError('登录页不是本机预览身份服务。')
    await page.locator('#username').fill(os.environ.get('PREVIEW_TEACHER_USERNAME', 'm01-staff'))
    await page.locator('#password').fill(password)
    await page.locator('#kc-login').click()
    await page.locator('[aria-label="当前登录用户"]').wait_for()


async def exercise(api_url, web, run_id, output):
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel='chrome', args=['--no-proxy-server'])
        context = await browser.new_context(locale='zh-CN', viewport={'width': 1202, 'height': 900})
        page = await context.new_page()
        page.set_default_timeout(20000)
        page.set_default_navigation_timeout(75000)
        await login(page)

        async def proxy(route):
            path = urlsplit(route.request.url)
            headers = {'access-control-allow-origin': web, 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
                       'access-control-allow-headers': '*'}
            if route.request.method == 'OPTIONS':
                await route.fulfill(status=204, headers=headers)
                return
            response = await route.fetch(url=api_url + path.path + (('?' + path.query) if path.query else ''))
            forwarded = {key: value for key, value in response.headers.items()
                         if key.lower() not in ('content-encoding', 'content-length', 'transfer-encoding')}
            await route.fulfill(status=response.status, body=await response.body(), headers={**forwarded, **headers})

        if api_url != API:
            await context.route(API + '/**', proxy)
        if web != WEB:
            stored = await page.evaluate('() => [{...localStorage},{...sessionStorage}]')
            await context.add_init_script(script=f'if(location.origin==={json.dumps(web)}){{'
                                          f'const stores={json.dumps(stored)};for(const [i,s] of stores.entries())'
                                          'for(const [k,v] of Object.entries(s))[localStorage,sessionStorage][i].setItem(k,v)}')
        title = f'附件核验 {run_id}'
        paper_name = f'混合核验 {run_id}'
        attachment = f'category,count,check\nGreen,2,{run_id}\n'.encode()
        await page.goto(web + '/admin/teaching/questions?view=mine-questions&category=practical&search=' + run_id)
        await page.get_by_role('button', name='新建实操题').click()
        await page.get_by_role('dialog', name='新建实操题').get_by_role('button', name='取消').click()
        await expect(page.get_by_role('searchbox', name='搜索题目')).to_have_value(run_id)
        await page.get_by_role('button', name='新建实操题').click()
        form = page.get_by_role('dialog', name='新建实操题')
        output.mkdir(parents=True, exist_ok=True)
        await form.get_by_label('题名', exact=True).fill(title)
        await form.get_by_role('textbox', name='题干', exact=True).fill('读取附件。Flag 1 填类别，Flag 2 填数量。')
        first_flag = form.get_by_role('textbox', name='Flag 1', exact=True)
        await expect(first_flag).to_have_value(re.compile(r'^flag\{[a-f0-9-]{36}\}$'))
        await expect(form.get_by_role('spinbutton', name='Flag 1 分数')).to_have_value('10')
        await page.screenshot(path=output / 'new-practical-question.png', animations='disabled')
        await first_flag.fill('Green')
        await form.get_by_role('button', name='添加等价 Flag', exact=True).click()
        await form.get_by_label('Flag 1 等价 Flag 1', exact=True).fill(' Green ')
        await form.get_by_label('Flag 1 分数').fill('2')
        await form.get_by_role('button', name='添加 Flag', exact=True).click()
        await form.get_by_label('Flag 2', exact=True).fill('2')
        await form.get_by_label('Flag 2 分数').fill('3')
        wp_input = form.get_by_label('上传 WP Markdown 文件')
        text = '# 核验方法\n\n按附件 category 与 count 两列核对。\n\n' + '\n'.join(f'- 记录 {n}' for n in range(28))
        await wp_input.set_input_files({'name': '解题记录.md', 'mimeType': 'text/markdown', 'buffer': text.encode()})
        wp = form.get_by_role('article', name='WP 预览')
        await expect(wp.get_by_role('heading', name='核验方法')).to_be_visible()
        await expect(form.get_by_text('解题记录.md', exact=True)).to_be_visible()
        assert await wp.evaluate('el => el.scrollHeight > el.clientHeight')
        await wp.scroll_into_view_if_needed()
        await page.screenshot(path=output / 'practical-wp-upload.png', animations='disabled')
        await wp_input.set_input_files({'name': '格式不符.txt', 'mimeType': 'text/plain', 'buffer': b'text'})
        await expect(form.get_by_text('请选择 .md 或 .markdown 文件。')).to_be_visible()
        await expect(wp.get_by_role('heading', name='核验方法')).to_be_visible()
        await expect(form.get_by_text('解题记录.md', exact=True)).to_be_visible()
        await wp_input.set_input_files({'name': '解题记录.md', 'mimeType': 'text/markdown', 'buffer': text.encode()})
        async with page.expect_response(lambda response: response.url.endswith('/attachments') and response.request.method == 'POST') as uploaded:
            await form.get_by_label('上传题目附件').set_input_files({'name': '记录.csv', 'mimeType': 'text/csv', 'buffer': attachment})
        assert (await uploaded.value).ok, '附件上传失败'
        file = await (await uploaded.value).json()
        output.mkdir(parents=True, exist_ok=True)
        manifest = {'runId': run_id, 'attachment': file['id']}
        (output / 'objects.json').write_text(json.dumps(manifest))
        await expect(form.get_by_text('记录.csv', exact=False)).to_be_visible()
        async with page.expect_response(lambda response: response.url.endswith('/questions') and response.request.method == 'POST') as saved:
            await form.get_by_role('button', name='保存题目').click()
        created = await (await saved.value).json()
        manifest['question'] = created['id']
        (output / 'objects.json').write_text(json.dumps(manifest))
        assert created['title'] == title and created['visibility'] == 'public' and created['readiness'] == 'ready'
        assert [sub['answers'] for sub in created['subquestions']] == [['Green', ' Green '], ['2']]
        row = page.get_by_role('row').filter(has=page.get_by_role('link', name=title, exact=True))
        await row.get_by_role('button', name='更多操作 ' + title).click()
        async with page.expect_response(lambda response: response.url.endswith('/questions/' + created['id'] + '/visibility')
                                        and response.request.method == 'PATCH') as changed:
            await page.get_by_role('menuitem', name='设为私有').click()
        receipt = await (await changed.value).json()
        assert receipt['visibility'] == 'private' and receipt['version'] == created['version'] + 1
        version_id = receipt['versionId']
        await expect(row.get_by_text('私有', exact=True)).to_be_visible()
        await page.goto(web + '/admin/teaching/questions/' + created['id'])
        async with page.expect_download() as received:
            await page.get_by_role('button', name='下载 记录.csv').click()
        assert Path(await (await received.value).path()).read_bytes() == attachment
        await page.goto(web + '/admin/teaching/papers?view=mine-papers')
        await page.get_by_role('button', name='创建试卷').click()
        await page.get_by_label('试卷名称').fill(paper_name)
        await page.get_by_role('button', name='开始组卷').click()
        await page.get_by_role('button', name='添加题目', exact=True).click()
        picker = page.get_by_role('dialog', name='添加题目')
        await picker.get_by_role('checkbox').first.check()
        await picker.get_by_role('button', name='实操题', exact=True).click()
        await picker.get_by_role('combobox', name='候选来源').click()
        await page.get_by_role('option', name='我的题库').click()
        await picker.get_by_role('searchbox').fill(title)
        await picker.get_by_role('searchbox').press('Enter')
        await picker.get_by_role('checkbox', name='选入' + title).check()
        async with page.expect_request(lambda request: ('/questions/' + created['id'] + '?versionId=' + version_id) in request.url):
            await picker.get_by_role('button', name='查看' + title + '的 WP').click()
        preview = page.get_by_role('dialog', name=title + ' · WP')
        await expect(preview.get_by_text('按附件 category 与 count 两列核对。')).to_be_visible()
        await page.screenshot(path=output / 'teacher-wp.png')
        await preview.get_by_role('button', name='返回选题').click()
        await expect(picker.get_by_role('checkbox', name='选入' + title)).to_be_checked()
        await picker.get_by_role('button', name='添加所选题目').click()
        await page.get_by_role('group', name='题目分类').get_by_role('button', name='实操题 1').click()
        await page.get_by_text(title, exact=True).click()
        await page.get_by_label(title + '小题 2 分值').fill('4.5')
        async with page.expect_response(lambda response: response.url.endswith('/papers') and response.request.method == 'POST') as saved_paper:
            await page.get_by_role('button', name='保存试卷').click()
        paper = await (await saved_paper.value).json()
        manifest['paper'] = paper['id']
        (output / 'objects.json').write_text(json.dumps(manifest))
        assert paper['category'] == 'mixed' and paper['practicalQuestionCount'] == paper['theoryQuestionCount'] == 1
        item = next(entry for entry in paper['items'] if entry['questionId'] == created['id'])
        assert item['questionVersionId'] == version_id and item['points'] == 6.5
        assert item['subquestionPoints'] == {sub['id']: score for sub, score in zip(created['subquestions'], (2, 4.5))}
        await page.goto(web + '/admin/teaching/papers/' + paper['id'])
        await page.get_by_role('group', name='题目分类').get_by_role('button', name='实操题 1').click()
        await page.get_by_text(title, exact=True).click()
        await expect(page.get_by_label(title + '小题 2 分值')).to_have_value('4.5')
        output.mkdir(parents=True, exist_ok=True)
        await page.screenshot(path=output / 'mixed-paper.png')
        await page.goto(web + '/admin/teaching/papers?view=mine-papers&search=' + run_id)
        row = page.get_by_role('row').filter(has=page.get_by_role('link', name=paper_name, exact=True))
        await expect(row.get_by_text('1题/6.5分')).to_be_visible()
        measurements = []
        for width in (1061, 1202):
            await page.set_viewport_size({'width': width, 'height': 900})
            for theme in ('cel', 'data-dense'):
                await page.evaluate("(theme)=>{localStorage.setItem('range-platform-theme',theme);document.documentElement.dataset.platformTheme=theme}",theme)
                await page.wait_for_timeout(250)
                sample = await row.evaluate("""row => {
                  const cell=id=>row.querySelector('[data-column-id="'+id+'"]'), box=el=>el.getBoundingClientRect();
                  const title=cell('title'), theory=cell('theory'), lab=cell('practical'), total=cell('points');
                  const body=row.closest('.admin-paginated-list-body'), action=cell('actions');
                  return { width: innerWidth, theme: document.documentElement.dataset.platformTheme,
                    pageOverflow: document.documentElement.scrollWidth-innerWidth, tableOverflow: body.scrollWidth-body.clientWidth,
                    titleWidth: box(title).width, theoryWidth: box(theory).width, labWidth: box(lab).width,
                    scoreGap: box(action).left - box(total).right,
                    clipped: [theory,lab].some(el => el.firstElementChild.scrollWidth > el.firstElementChild.clientWidth),
                    actionsFit: [...action.querySelectorAll('a,button')].every(el => box(el).right <= box(action).right) };
                }""")
                measurements.append(sample)
                await page.screenshot(path=output / f'{theme}-{width}-papers.png')
        (output / 'measurements.json').write_text(json.dumps(measurements,indent=2))
        assert all(row['pageOverflow'] == 0 and row['tableOverflow'] <= 1 and row['scoreGap'] >= 0 and not row['clipped'] and row['actionsFit']
                   for row in measurements), measurements
        await page.set_viewport_size({'width': 1440, 'height': 900})
        await page.get_by_role('tab',name='平台试卷').click()
        await expect(page.get_by_role('columnheader',name='创建人')).to_be_visible()
        for width in (1061, 1202):
            await page.set_viewport_size({'width': width, 'height': 900})
            for theme in ('cel', 'data-dense'):
                await page.evaluate("(theme)=>document.documentElement.dataset.platformTheme=theme", theme)
                await page.wait_for_timeout(250)
                overflow = await page.locator('.admin-paginated-list-body').evaluate('el=>el.scrollWidth-el.clientWidth')
                assert overflow <= 1, (width,theme,overflow)
                await page.screenshot(path=output / f'{theme}-{width}-platform-papers.png')
        (output / 'result.json').write_text(json.dumps({
            'web': web, 'storage': 'local-preview', 'attachmentBytesVerified': len(attachment),
            'theoryQuestions': 1, 'practicalQuestions': 1, 'subquestionPoints': [2, 4.5],
            'fixedVersionVerified': True, 'equivalentAnswersVerified': True, 'cancelRetainedSearch': True,
            'teacherWpVersionVerified': True,
        }, ensure_ascii=False, indent=2))
        await browser.close()


if __name__ == '__main__':
    args = argparse.ArgumentParser(description='在本机预览数据库副本上验证附件、实操题和混合组卷。')
    args.add_argument('--api-image', help='默认使用本机 r12-api 正在运行的镜像')
    args.add_argument('--web-port', type=int, default=13521)
    args.add_argument('--output', type=Path, default=Path('/tmp/practical-paper-preview'))
    options = args.parse_args()
    run_id = secrets.token_hex(4)
    with isolated_api(options.api_image, run_id) as api:
        asyncio.run(exercise(api, f'http://127.0.0.1:{options.web_port}', run_id, options.output))
    print(f'附件与混合组卷核验通过，临时 API 和数据库已回收。结果位于 {options.output}')
