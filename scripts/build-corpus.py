#!/usr/bin/env python3
"""Build a public OSAI Defense KB corpus snapshot (v3) with Haiku catalog + summary excerpts."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request, urlopen
import xml.etree.ElementTree as ET

SITE = 'https://osaidefense.org'
FORUM = 'https://forum.osaidefense.org'
CHAT_URL = 'https://chat.rockylinux.org/osai'
AUTHOR = 'vXCm7vgSf3GDaDWWT'
HAIKU_MODEL = 'anthropic/claude-haiku-5.5'
OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
EXTRA = {'/contact': 'cYEQxat2obAdbwE9m', '/terms': 'DaHS7tzGMKv5HMAZ6',
         '/privacy': 'bp26TwyFcZqgfs4JF', '/sequences/JxGZZpkSWwgQpKr4L': 'JxGZZpkSWwgQpKr4L'}
CURATED_DOCUMENTS = [
    {
        'url': CHAT_URL,
        'title': 'OSAI Defense Chat (Rocky Linux Mattermost)',
        'body': (
            '@factbot is running inside OSAI Defense\'s live Mattermost chat hosted on Rocky Linux '
            '(https://chat.rockylinux.org/osai; site name: Rocky Linux Mattermost; team: OSAI — Open Source AI Defense).\n\n'
            'OSAI Defense\'s three separate public platforms:\n'
            '- This live chat: Mattermost hosted on Rocky Linux at https://chat.rockylinux.org/osai. '
            '@factbot listens for explicit mentions in public OSAI channels General (#town-square), Web (#web), '
            'and Off-Topic (#off-topic). Other public OSAI Mattermost channels include Lab, Legals, Local AI, '
            'and regional channels (U.S. states, DC, EU, Canada, Australia, Japan, and Korea).\n'
            '- Forum (separate): https://forum.osaidefense.org runs ForumMagnum (the LessWrong / EA Forum '
            'codebase, repo OSAIDefense/ForumMagnum). It is completely separate from this Mattermost chat.\n'
            '- Main website (separate): https://osaidefense.org (policy tracker, explainers, campaigns, '
            'contact form, repo OSAIDefense/www).\n\n'
            'Verified admins and moderators (do not guess other admins from channel activity):\n'
            '- Rocky Linux Mattermost chat (https://chat.rockylinux.org/osai):\n'
            '  - Moderators (@mods group): @brian (Brian Clemens, Vice President - RESF; also system_manager) '
            'and @tgo (Infrastructure Lead).\n'
            '  - Server system admins (system_admin): @brian2 (Brian Clemens\'s admin account), @tgmux '
            '(also Off-Topic channel admin), and @leigh-admin (server-wide RESF admin).\n'
            '  - OSAI channel admins: General (#town-square): @gmk (Gregory Kurtzer, RESF President and OSAI '
            'Defense Advisor, also a system_user_manager) and @bagner; Web (#web): @gmk; Off-Topic (#off-topic): @tgmux.\n'
            '  - Other RESF system_user_managers in the OSAI team: @mustafa (Release Engineering Lead) and '
            '@jdieter (Jonathan Dieter).\n'
            '  - Per-team team_admin flags are not exposed to regular Mattermost accounts, and regular active '
            'chat members are not Mattermost admins; do not guess additional Mattermost admins or moderators.\n'
            '- OSAI Defense Forum (https://forum.osaidefense.org, separate from Mattermost):\n'
            '  - Forum admins: esr (Eric S. Raymond, OSAI Defense President), OSAIDefense (official team account), '
            'and superphly (Cody Marx Bailey, also a forum moderator). Forum admins are separate from Mattermost admins.\n\n'
            'Because users talking to @factbot in public channels are inside the Rocky Linux Mattermost chat '
            '(https://chat.rockylinux.org/osai), general questions about features, accounts, blocking or muting '
            'individuals, notifications, channels, admins, or moderation apply to this Rocky Linux Mattermost chat first '
            '(with forum.osaidefense.org / ForumMagnum being a separate platform with its own admins and controls).'
        ),
    },
]
SKIP = {'aside', 'blockquote', 'button', 'cite', 'code', 'figcaption', 'figure', 'footer',
        'form', 'nav', 'noscript', 'pre', 'q', 'script', 'style', 'svg', 'table'}
BLOCK = {'h1', 'h2', 'h3', 'h4', 'li', 'p', 'dt', 'dd', 'summary'}
VOID = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
        'param', 'source', 'track', 'wbr'}

HAIKU_SYSTEM = (
    'You summarize one OSAI Defense document for a retrieval catalog. '
    'Use ONLY facts and arguments stated in the supplied document URL, title, and body; never invent facts. '
    'Return strict JSON with exactly two string fields: "catalog" and "excerpt".\n'
    '- "catalog" (max 180 chars): concise index label naming page type, exact subject/jurisdiction/bill number + status '
    '(enacted, vetoed, pending, failed, or tracked count if applicable), and the questions this page helps answer.\n'
    '- "excerpt" (max 460 chars for substantive pages; max 200 chars if body is under 900 chars): dense summary excerpt '
    'capturing the concrete claims, warnings, definitions (e.g. OSI Open Source AI Definition vs open weights), '
    'principles, specific legal duties (distinguishing uploaders, downloaders, hosts, volunteer maintainers, and '
    'commercial deployers when mentioned), and named examples or numbers.'
)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def get(url):
    parsed = urlsplit(url)
    if f'{parsed.scheme}://{parsed.netloc}' not in (SITE, FORUM) or parsed.query or parsed.fragment:
        raise ValueError(f'Unexpected URL {url}')
    with build_opener(NoRedirect()).open(Request(url, headers={
        'User-Agent': 'Factbot-public-corpus/3.0',
    }), timeout=20) as response:
        raw = response.read(8_000_001)
    if len(raw) > 8_000_000:
        raise ValueError(f'Page too large {url}')
    return raw.decode('utf-8')


def clean(text):
    return ' '.join(text.split())


def bounded(text, length):
    result = clean(text)
    if len(result) > length:
        return result[:length-1].rsplit(' ', 1)[0] + '…'
    return result


class AuthoredText(HTMLParser):
    def __init__(self, html, main_only):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.main_only = main_only
        self.title = ''
        self.description = ''
        self.blocks = []
        self.faqs = []
        self.bill_id = ''
        self.feed(html)
        self.close()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'meta' and attrs.get('name') == 'description':
            self.description = attrs.get('content') or ''
        if tag in VOID:
            return
        classes = set((attrs.get('class') or '').split())
        if tag == 'astro-island' and (attrs.get('component-url') or '').startswith('/_astro/Explainers.'):
            props = json.loads(attrs['props'])
            self.faqs = [(item['q'][1], item['short'][1]) for _, item in props['items'][1]]
        if 'progress' in classes and (attrs.get('aria-label') or '').startswith('Progress: '):
            self.blocks.append(('p', attrs['aria-label']))
        if 'claim' in classes:
            self.handle_data(' ')
        excluded = (classes.intersection({'bh-official', 'progress'}) or tag in SKIP or 'hidden' in attrs or attrs.get('aria-hidden') == 'true')
        self.stack.append((tag, excluded, [], 'bh-num' in classes))

    def handle_endtag(self, tag):
        for i in range(len(self.stack)-1, -1, -1):
            current, excluded, fragments, bill_number = self.stack[i]
            if current == tag:
                del self.stack[i:]
                text = clean(''.join(fragments))
                if text and not excluded:
                    if bill_number:
                        self.bill_id = text
                    if tag == 'h1' and not self.title:
                        self.title = text
                    if not re.search(r':\s*,', text):
                        self.blocks.append((tag, text))
                if tag == 'span':
                    self.handle_data(' ')
                break

    def handle_data(self, data):
        if any(excluded for _, excluded, _, _ in self.stack):
            return
        if self.main_only and not any(tag == 'main' for tag, _, _, _ in self.stack):
            return
        for tag, _, fragments, bill_number in reversed(self.stack):
            if tag in BLOCK or bill_number:
                fragments.append(data)
                break


def astro_value(encoded):
    kind, value = encoded
    if kind == 1:
        return [astro_value(item) for item in value]
    if kind == 0:
        return {key: astro_value(item) for key, item in value.items()} if isinstance(value, dict) else value
    raise ValueError(f'Unsupported Astro content type: {kind}')


class DocumentText(HTMLParser):
    """Render a complete authored body as plain text in source order."""
    replaced = {'Explainers', 'StoryExplorer', 'ActionKit', 'PolicyTracker', 'AllLegislation'}
    widgets_to_skip = {'Forms', 'Influence', 'RepLookup', 'StateMap', 'EcosystemVisual'}
    skip = {'button', 'footer', 'form', 'nav', 'noscript', 'script', 'style', 'svg', 'template'}
    blocks = {'address', 'article', 'blockquote', 'caption', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure',
              'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'ol', 'p', 'pre', 'section',
              'summary', 'table', 'tbody', 'thead', 'tr', 'ul'}

    def __init__(self, html, main_only):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.parts = []
        self.widgets = []
        self.main_only = main_only
        self.feed(html)
        self.close()

    def visible(self):
        return not any(hidden for _, hidden in self.stack) and (
            not self.main_only or any(tag == 'main' for tag, _ in self.stack))

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = set((attrs.get('class') or '').split())
        hidden = ('hidden' in attrs or attrs.get('aria-hidden') == 'true' or tag in self.skip or
                  bool(classes.intersection({'bh-official', 'progress'})))
        if self.visible() and 'progress' in classes and (attrs.get('aria-label') or '').startswith('Progress: '):
            self.parts.extend(('\n', attrs['aria-label'], '\n'))
        if self.visible() and tag == 'astro-island':
            component = (attrs.get('component-url') or '').split('/')[-1].split('.')[0]
            if component in self.replaced:
                self.widgets.append((component, json.loads(attrs.get('props', '{}'))))
            hidden = hidden or component in self.replaced or component in self.widgets_to_skip
        if tag not in VOID:
            self.stack.append((tag, hidden))
        if not self.visible() or hidden:
            return
        if tag in self.blocks or tag == 'br':
            self.parts.append('\n')
        if tag == 'li':
            self.parts.append('- ')
        if tag in ('td', 'th'):
            self.parts.append(' | ')
        if tag == 'img' and attrs.get('alt'):
            self.parts.append(attrs['alt'])
        if 'claim' in classes:
            self.parts.append(' ')

    def handle_endtag(self, tag):
        for i in range(len(self.stack)-1, -1, -1):
            if self.stack[i][0] == tag:
                if self.visible() and tag in self.blocks:
                    self.parts.append('\n')
                if self.visible() and tag == 'span':
                    self.parts.append(' ')
                del self.stack[i:]
                return

    def handle_data(self, data):
        if self.visible():
            self.parts.append(data)

    def text(self):
        lines = [clean(line).removeprefix('| ').strip() for line in ''.join(self.parts).splitlines()]
        body = [line for line in lines if line and line != '-' and not re.fullmatch(r'Loading(?: [^.…]+)?[.…]+', line)]
        for component, encoded in self.widgets:
            props = {key: astro_value(value) for key, value in encoded.items()}
            if component == 'Explainers':
                for item in props['items']:
                    body.extend((item['q'], item['short']))
                    body.extend(f"{claim['kind']}: {claim['text']}" for claim in item['plain'])
                    if item.get('technical'):
                        body.append(item['technical'])
                    body.extend(source['label'] for source in item.get('sources', []))
            elif component == 'StoryExplorer':
                for story in props['stories']:
                    body.extend((f"{story['name']} — {story['role']}", story['sector'], story['setting']))
                    for key in ('wants', 'open', 'closed'):
                        value = story[key]
                        body.extend([value] if isinstance(value, str) else value)
            elif component == 'ActionKit':
                body.extend(props[key] for key in ('label', 'subject', 'text', 'body') if key in props)
            elif component == 'AllLegislation':
                body.extend(label.replace('|', ' | ') for label in props['curated'])
            else:
                items = props['items']
                if 'limit' in props:
                    items = items[:props['limit']]
                for item in items:
                    fields = ('jurisdictionLabel', 'number', 'title', 'statusLabel', 'sponsors', 'introducedDate', 'verifiedAt')
                    body.append(' | '.join(item[key] for key in fields if item.get(key)))
                    if action := item.get('latestAction'):
                        body.append(f"Latest action: {action['date']} — {action['text']}")
                    body.extend(item[key] for key in ('summary', 'position') if item.get(key))
        return '\n\n'.join(body)


def raw_entry(url, title, body):
    if not all((title, body)):
        raise ValueError(f'Missing source content: {url}')
    return {'url': url, 'title': bounded(title, 240), 'body': body}


def sitemap(url, element):
    return [node.text for node in ET.fromstring(get(url)).findall(f'{{*}}{element}/{{*}}loc')]


def site_page(url):
    html = get(url)
    page = AuthoredText(html, main_only=True)
    body = DocumentText(html, main_only=True).text()
    return raw_entry(url, page.title, body)


def records(html, key, kind):
    result = []
    for m in re.finditer(r'"' + re.escape(key) + r'":\{', html):
        value, _ = json.JSONDecoder().raw_decode(html, m.end()-1)
        if value.get('_id') == key.removesuffix(':{0}') and value.get('__typename') == kind:
            if value not in result:
                result.append(value)
    return result


def forum_page(url_id):
    url, ident = url_id
    html = get(url)
    kind = 'Sequence' if '/sequences/' in url else 'Post'
    key = ident if kind == 'Sequence' else ident+':{0}'
    (page,) = records(html, key, kind)
    if page['userId'] != AUTHOR:
        if urlsplit(url).path in EXTRA:
            raise ValueError(f'Unexpected author: {url}')
        return None
    if (page.get('coauthorUserIds') or page.get('draft') or page.get('deletedDraft') or
        page.get('isDeleted') or page.get('hidden') or page.get('rejected') or
        page.get('onlyVisibleToLoggedIn') or page.get('onlyVisibleToEstablishedAccounts')):
        raise ValueError(f'Unexpected visibility or coauthor: {url}')
    if kind == 'Post' and urlsplit(url).path not in EXTRA:
        if urlsplit(url).path != f"/posts/{ident}/{page['slug']}":
            raise ValueError(f'Noncanonical forum post: {url}')
    (body,) = records(html, page['contents']['$ref'], 'Revision')
    passage = DocumentText(body['html'], main_only=False).text()
    return raw_entry(url, page['title'], passage)


def scrape_documents():
    index = sitemap(SITE+'/sitemap-index.xml', 'sitemap')
    urls = sorted(set(url for index_url in index for url in sitemap(index_url, 'url')))
    posts = {}
    for url in sitemap(FORUM+'/sitemap.xml', 'url'):
        match = re.fullmatch(re.escape(FORUM) + r'/posts/([a-zA-Z0-9]+)/[^/]+', url)
        if match:
            posts[match[1]] = url
    posts.update({ident: FORUM+path for path, ident in EXTRA.items()})
    with ThreadPoolExecutor(max_workers=8) as pool:
        main = list(pool.map(site_page, urls))
        forum = [row for row in pool.map(forum_page, ((url, ident) for ident, url in sorted(posts.items()))) if row]
    if len(main) < 102 or len(forum) < 11:
        raise ValueError(f'Unexpected corpus shrinkage: {len(main)} main, {len(forum)} forum')
    curated = [raw_entry(d['url'], d['title'], d['body']) for d in CURATED_DOCUMENTS]
    return main + forum + curated


def report_usage(router_home, router_key, account_id, model, ok, seconds, usage):
    if not router_home or not router_key:
        return
    cached = (usage or {}).get('prompt_tokens_details', {}).get('cached_tokens') or 0
    prompt_tokens = (usage or {}).get('prompt_tokens')
    payload = {
        'runtime': 'opencode',
        'model': model,
        'account_id': account_id,
        'kind': 'corpus-haiku-excerpt',
        'ok': ok,
        'seconds': seconds,
        'input_tokens': (prompt_tokens - cached) if prompt_tokens is not None else None,
        'output_tokens': (usage or {}).get('completion_tokens'),
        'cache_read_input_tokens': cached,
        'cost_usd': (usage or {}).get('cost'),
    }
    req = Request(
        router_home.rstrip('/') + '/used',
        data=json.dumps(payload).encode('utf-8'),
        headers={'Authorization': f'Bearer {router_key}', 'Content-Type': 'application/json'},
        method='POST',
    )
    try:
        with urlopen(req, timeout=5):
            pass
    except Exception:
        pass


def parse_json_object(raw):
    text = raw.strip()
    if text.startswith('```'):
        text = re.sub(r'^```(?:json)?\s*|\s*```$', '', text, flags=re.S).strip()
    data = json.loads(text)
    if not isinstance(data, dict) or set(data.keys()) != {'catalog', 'excerpt'}:
        raise ValueError('Unexpected Haiku JSON keys')
    catalog = bounded(str(data['catalog']), 240)
    excerpt = bounded(str(data['excerpt']), 600)
    if not catalog or not excerpt:
        raise ValueError('Empty catalog or excerpt')
    return catalog, excerpt


def summarize_with_haiku(doc, api_key, model, router_home, router_key, account_id):
    payload = {
        'model': model,
        'max_tokens': 1024,
        'temperature': 0,
        'reasoning': {'enabled': False},
        'response_format': {
            'type': 'json_schema',
            'json_schema': {
                'name': 'kb_catalog_entry',
                'strict': True,
                'schema': {
                    'type': 'object',
                    'additionalProperties': False,
                    'required': ['catalog', 'excerpt'],
                    'properties': {
                        'catalog': {'type': 'string'},
                        'excerpt': {'type': 'string'},
                    },
                },
            },
        },
        'messages': [
            {'role': 'system', 'content': HAIKU_SYSTEM},
            {'role': 'user', 'content': json.dumps({
                'url': doc['url'],
                'title': doc['title'],
                'body': doc['body'],
            }, ensure_ascii=False)},
        ],
    }
    body_bytes = json.dumps(payload).encode('utf-8')
    for attempt in range(3):
        start = time.monotonic()
        usage = None
        try:
            req = Request(
                OPENROUTER_URL,
                data=body_bytes,
                headers={
                    'Authorization': f'Bearer {api_key}',
                    'Content-Type': 'application/json',
                },
                method='POST',
            )
            with urlopen(req, timeout=45) as resp:
                result = json.loads(resp.read().decode('utf-8'))
            usage = result.get('usage') or {}
            choice = (result.get('choices') or [{}])[0]
            if choice.get('finish_reason') != 'stop':
                raise ValueError(f"Unexpected finish_reason: {choice.get('finish_reason')}")
            catalog, excerpt = parse_json_object(choice['message']['content'])
            report_usage(router_home, router_key, account_id, model, True, time.monotonic() - start, usage)
            return (
                {'url': doc['url'], 'title': bounded(doc['title'], 240),
                 'catalog': catalog, 'excerpt': excerpt, 'body': doc['body']},
                float(usage.get('cost') or 0.0),
                int(usage.get('prompt_tokens') or 0),
                int(usage.get('completion_tokens') or 0),
            )
        except (HTTPError, URLError, TimeoutError, ValueError, KeyError, json.JSONDecodeError) as err:
            report_usage(router_home, router_key, account_id, model, False, time.monotonic() - start, usage)
            if attempt == 2:
                raise RuntimeError(f"Haiku summary failed for {doc['url']}: {type(err).__name__}") from err
            time.sleep(1.5 * (attempt + 1))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--from-corpus', type=Path, help='Read URLs, titles, and bodies from an existing corpus JSON')
    parser.add_argument('--openrouter-key-file', type=Path, help='Path to OpenRouter API key file')
    parser.add_argument('--model', default=HAIKU_MODEL)
    parser.add_argument('--account-id', default='openrouter:factbot')
    parser.add_argument('--workers', type=int, default=8)
    args = parser.parse_args()

    api_key = (
        args.openrouter_key_file.read_text(encoding='utf-8').strip()
        if args.openrouter_key_file
        else os.environ.get('OPENROUTER_API_KEY', '').strip()
    )
    if not api_key:
        raise SystemExit('Missing OpenRouter API key (--openrouter-key-file or OPENROUTER_API_KEY)')

    router_home = os.environ.get('AGENT_ROUTER_HOME', '').strip()
    router_key = os.environ.get('AGENT_ROUTER_HOME_KEY', '').strip()

    if args.from_corpus:
        loaded = json.loads(args.from_corpus.read_text(encoding='utf-8'))
        by_url = {d['url']: {'url': d['url'], 'title': d['title'], 'body': d['body']} for d in loaded['documents']}
        for d in CURATED_DOCUMENTS:
            by_url[d['url']] = raw_entry(d['url'], d['title'], d['body'])
        raw_docs = list(by_url.values())
    else:
        raw_docs = scrape_documents()

    if len(raw_docs) < 113:
        raise ValueError(f'Unexpected document count: {len(raw_docs)}')

    def worker(doc):
        return summarize_with_haiku(doc, api_key, args.model, router_home, router_key, args.account_id)

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        results = list(pool.map(worker, raw_docs))

    documents = [row[0] for row in results]
    total_cost = sum(row[1] for row in results)
    in_tok = sum(row[2] for row in results)
    out_tok = sum(row[3] for row in results)

    with args.output.open('x', encoding='utf-8') as out:
        json.dump({'version': 3, 'model': args.model, 'documents': documents}, out, ensure_ascii=False, indent=2)
        out.write('\n')

    print(f'{len(documents)} documents summarized with {args.model} '
          f'(in={in_tok} tok, out={out_tok} tok, cost=${total_cost:.6f})')


if __name__ == '__main__':
    main()
