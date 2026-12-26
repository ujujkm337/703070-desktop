import React, { useState } from 'react';

// Безопасный markdown-lite без dangerouslySetInnerHTML и внешних библиотек:
// код-блоки, заголовки, списки, цитаты, жирный, inline-код, http(s)-ссылки.

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let rest = text;
  let key = 0;
  const pushText = (t: string) => {
    if (t) nodes.push(t);
  };
  while (rest.length > 0) {
    const codeIdx = rest.indexOf('`');
    const boldIdx = rest.indexOf('**');
    const linkIdx = rest.indexOf('[');
    const candidates: { idx: number; kind: 'code' | 'bold' | 'link' }[] = [];
    if (codeIdx >= 0) candidates.push({ idx: codeIdx, kind: 'code' });
    if (boldIdx >= 0) candidates.push({ idx: boldIdx, kind: 'bold' });
    if (linkIdx >= 0) candidates.push({ idx: linkIdx, kind: 'link' });
    if (candidates.length === 0) {
      pushText(rest);
      break;
    }
    candidates.sort((a, b) => a.idx - b.idx);
    const next = candidates[0];
    pushText(rest.slice(0, next.idx));
    rest = rest.slice(next.idx);
    key += 1;
    const k = `${keyPrefix}-${key}`;
    if (next.kind === 'code') {
      const end = rest.indexOf('`', 1);
      if (end < 0) {
        pushText(rest);
        break;
      }
      nodes.push(<code key={k} className="inline-code">{rest.slice(1, end)}</code>);
      rest = rest.slice(end + 1);
    } else if (next.kind === 'bold') {
      const end = rest.indexOf('**', 2);
      if (end < 0) {
        pushText(rest);
        break;
      }
      nodes.push(<strong key={k}>{rest.slice(2, end)}</strong>);
      rest = rest.slice(end + 2);
    } else {
      const close = rest.indexOf(']');
      const openParen = close >= 0 ? rest.indexOf('(', close) : -1;
      const closeParen = openParen >= 0 ? rest.indexOf(')', openParen) : -1;
      if (close < 0 || openParen < 0 || closeParen < 0) {
        pushText(rest.slice(0, 1));
        rest = rest.slice(1);
        continue;
      }
      const label = rest.slice(1, close);
      const url = rest.slice(openParen + 1, closeParen).trim();
      if (/^https?:\/\//i.test(url)) {
        nodes.push(
          <a key={k} href={url} target="_blank" rel="noreferrer">
            {label}
          </a>,
        );
      } else {
        pushText(label);
      }
      rest = rest.slice(closeParen + 1);
    }
  }
  return nodes;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // буфер обмена недоступен — молча игнорируем
    }
  };
  return (
    <div className="code-block">
      <div className="code-block-head">
        <span>{lang || 'code'}</span>
        <button type="button" className="mini-btn" onClick={copy}>
          {copied ? 'Скопировано' : 'Копировать'}
        </button>
      </div>
      <pre>{code}</pre>
    </div>
  );
}

export default function RichText({ text }: { text: string }) {
  if (!text) return null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let key = 0;
  const nextKey = () => `b${(key += 1)}`;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // fenced code
    const fence = trimmed.match(/^```(\S*)\s*$/);
    if (fence) {
      const lang = fence[1] || '';
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1; // закрывающий fence
      blocks.push(<CodeBlock key={nextKey()} lang={lang} code={buf.join('\n')} />);
      continue;
    }

    if (!trimmed) {
      i += 1;
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2], nextKey());
      const cls = `md-h md-h${level}`;
      const k = nextKey();
      if (level <= 2) blocks.push(<h3 key={k} className={cls}>{content}</h3>);
      else blocks.push(<h4 key={k} className={cls}>{content}</h4>);
      i += 1;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        buf.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={nextKey()} className="md-quote">
          {renderInline(buf.join(' '), nextKey())}
        </blockquote>,
      );
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(<li key={items.length}>{renderInline(lines[i].trim().replace(/^[-*]\s+/, ''), nextKey())}</li>);
        i += 1;
      }
      blocks.push(
        <ul key={nextKey()} className="md-list">
          {items}
        </ul>,
      );
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        items.push(<li key={items.length}>{renderInline(lines[i].trim().replace(/^\d+[.)]\s+/, ''), nextKey())}</li>);
        i += 1;
      }
      blocks.push(
        <ol key={nextKey()} className="md-list">
          {items}
        </ol>,
      );
      continue;
    }

    // обычный параграф до пустой строки
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() !== '') {
      if (/^```/.test(lines[i].trim()) && para.length > 0) break;
      para.push(lines[i].trim());
      i += 1;
    }
    blocks.push(
      <p key={nextKey()} className="md-p">
        {renderInline(para.join(' '), nextKey())}
      </p>,
    );
  }
  return <div className="rich-text">{blocks}</div>;
}
