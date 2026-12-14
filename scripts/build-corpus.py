#!/usr/bin/env python3
"""Build a public OSAI Defense corpus snapshot. No login, API keys, or writes to either site."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request
import xml.etree.ElementTree as ET

SITE = 'https://osaidefense.org'
FORUM = 'https://forum.osaidefense.org'
AUTHOR = 'vXCm7vgSf3GDaDWWT'
EXTRA = {'/contact': 'cYEQxat2obAdbwE9m', '/terms': 'DaHS7tzGMKv5HMAZ6',
         '/privacy': 'bp26TwyFcZqgfs4JF', '/sequences/JxGZZpkSWwgQpKr4L': 'JxGZZpkSWwgQpKr4L'}
SKIP = {'aside', 'blockquote', 'button', 'cite', 'code', 'figcaption', 'figure', 'footer',
        'form', 'nav', 'noscript', 'pre', 'q', 'script', 'style', 'svg', 'table'}
BLOCK = {'h1', 'h2', 'h3', 'h4', 'li', 'p', 'dt', 'dd', 'summary'}
# Authored page descriptions that name the situations where the page matters.
# Keep these concise and review against the source when rebuilding.
DESCRIPTIONS = {
    SITE+'/why-open-ai/': (
        'Arguments for open-weight and open-source AI: small and neighborhood businesses '
        'can run models locally on their own hardware, protect sensitive customer data, '
        'avoid dependence on a vendor or an enterprise contract, and benefit from competition.'
    ),
    SITE+'/campaigns/stop-the-trace-act/': (
        'OSAI Defense’s position opposing the TRACE Act, H.R. 11301, as written: Congress '
        'should not require government ID to upload or share covered open AI models or '
        'force downloaders to register personal details. Addresses foreign-model risks, '
        'anonymous research, and harm to small hosts and independent developers.'
    ),
    SITE+'/principles/': (
        'OSAI Defense policy positions on proportionate AI safety regulation, '
        'protecting volunteer open-source maintainers and weight publishers from compliance '
        'duties made for large commercial deployments, scaling duties with risk and resources, '
        'and avoiding industry capture by dominant AI companies.'
    ),
    SITE+'/campaigns/protect-open-source-in-the-states/': (
        'State campaign to protect open-weight sharing, volunteer developers and independent '
        'open-source maintainers from disproportionate obligations and liability designed '
        'for commercial AI companies.'
    ),
    FORUM+'/posts/GYXPEWLm3qDfE2BBG/eight-principles-for-ai-policy': (
        'OSAI Defense’s eight official AI policy principles. When weighing AI safety obligations, '
        'protect individual and open-source developers, scale duties to risk and resources, '
        'and keep rulemaking open to independent experts and smaller developers.'
    ),
}
VOID = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
        'param', 'source', 'track', 'wbr'}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def get(url):
    parsed = urlsplit(url)
    if f'{parsed.scheme}://{parsed.netloc}' not in (SITE, FORUM) or parsed.query or parsed.fragment:
        raise ValueError(f'Unexpected URL {url}')
    with build_opener(NoRedirect()).open(Request(url, headers={
        'User-Agent': 'Factbot-public-corpus/1.0',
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


def excerpt(blocks):
    # Keep substantive late policy sections before filling the budget from the lead.
    headings = re.compile(
        r'position|argument|principle|takeaway|what .* (do|means|believes)|why|example|prediction|correct|moderation|first post|curation|voting', re.I)
    position = re.compile(r'^(?:(?:OSAI Defense|Our) )?Position(?:[ .:]|$)', re.I)
    explicit, priority, remaining = [], [], []
    section = False
    for i, (tag, text) in enumerate(blocks):
        if tag in ('h2', 'h3', 'h4'):
            section = bool(headings.search(text))
        if text.isdecimal() or text in ('Loading…', 'Loading...'):
            continue
        if tag == 'p' and (position.search(text) or text.startswith('Progress: ')):
            explicit.append((i, text))
        else:
            (priority if section else remaining).append((i, text))
    chosen = {}
    seen = set()
    used = 0
    for i, text in explicit + remaining[:2] + priority + remaining[2:]:
        text = bounded(text, 480)
        if text not in seen and used + len(text) + 2 <= 2400:
            chosen[i] = text
            seen.add(text)
            used += len(text) + 2
    passage = []
    section_has_body = False
    for i in reversed(range(len(blocks))):
        tag = blocks[i][0]
        if tag in ('h2', 'h3', 'h4'):
            if section_has_body and i in chosen:
                passage.append(chosen[i])
            section_has_body = False
        elif i in chosen:
            passage.append(chosen[i])
            section_has_body = True
    return '\n\n'.join(reversed(passage))



def topic_description(lead, blocks):
    headings = [text for tag, text in blocks if tag in ('h2', 'h3', 'h4', 'summary')
                and len(text) <= 120 and not text.startswith(('Your voice matters', 'Now you know'))]
    questions = []
    for tag, text in blocks:
        if tag in ('p', 'li', 'summary'):
            first = re.match(r'^([^.!?]{8,115}\?)', text)
            if first:
                questions.append(first[1])
    topics = '; '.join(dict.fromkeys(questions + headings))
    return ' '.join(filter(None, (bounded(lead, 300), topics)))


def entry(url, title, description, body):
    if not all((title, description, body)):
        raise ValueError(f'Missing source content: {url}')
    description = DESCRIPTIONS.get(url, description)
    return {'url': url, 'title': bounded(title, 240),
            'description': bounded(description, 600), 'excerpt': body}


def sitemap(url, element):
    return [node.text for node in ET.fromstring(get(url)).findall(f'{{*}}{element}/{{*}}loc')]


def site_page(url):
    page = AuthoredText(get(url), main_only=True)
    lead = page.description or page.title
    path = urlsplit(url).path
    if page.faqs:
        if len(page.faqs) != 10:
            raise ValueError(f'Unexpected explainer FAQ count: {url}')
        description = topic_description(lead, [('h2', question) for question, _ in page.faqs])
        body = '\n\n'.join(f'{question} {bounded(short, 155)}' for question, short in page.faqs)
        return entry(url, page.title, description, body)
    if page.bill_id:
        jurisdiction = page.blocks[0][1].split(' · ')[0]
        lead = f"{page.title} ({jurisdiction} {page.bill_id}). {lead}"
    description = lead if path.startswith('/policy-tracker/') else topic_description(lead, page.blocks)
    if page.bill_id:
        page.blocks.insert(0, ('p', page.bill_id))
    return entry(url, page.title, description, excerpt(page.blocks))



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
    parsed = AuthoredText(body['html'], main_only=False)
    passage = excerpt(parsed.blocks)
    if kind == 'Sequence':
        passage = bounded(body['plaintextDescription'], 600)
    # The opening paragraphs are author-written topic descriptions, with quoted
    # blocks and page furniture already removed by AuthoredText.
    description = ' '.join(text for tag, text in parsed.blocks[:4] if tag == 'p')
    return entry(url, page['title'], topic_description(description or page['title'], parsed.blocks), passage)


def build():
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
    return main, forum


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    main, forum = build()
    with args.output.open('x') as out:
        json.dump(main+forum, out, ensure_ascii=False, indent=2)
        out.write('\n')
    print(f'{len(main)} main site pages, {len(forum)} verified forum pages')
