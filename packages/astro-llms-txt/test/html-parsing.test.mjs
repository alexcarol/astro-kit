// Regression tests for how extractPage reads built HTML through node-html-parser.
//
// node-html-parser is a `^` dependency and changes its parsing in patch releases,
// so these pin the output for HTML that real Astro builds produce: entities,
// raw-text elements, comments, islands, code blocks, and the elements we strip.
// If one of these fails after a dependency update, the parser changed what
// ends up in llms.txt / llms-full.txt.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { extractPage } from '../src/index.mjs';

let tempDir;
let count = 0;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'llms-txt-parsing-'));
});

afterAll(() => rm(tempDir, { recursive: true, force: true }));

async function extract(html, titleSource = 'h1') {
  const path = join(tempDir, `page-${count++}.html`);
  await writeFile(path, html, 'utf-8');
  return extractPage(path, titleSource);
}

function page({ head = '<title>Page</title>', main }) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">${head}</head><body><main>${main}</main></body></html>`;
}

describe('HTML entities', () => {
  const html = page({
    head: '<title>Tom &amp; Jerry&nbsp;&mdash; &#x27;quoted&#39;</title>'
      + '<meta name="description" content="A &amp; B &lt;tag&gt; &quot;q&quot; &copy;">',
    main: '<p>5 &lt; 6 &amp;&amp; caf&eacute; &hellip; &NotAnEntity;</p>',
  });

  it('decodes entities in the title', async () => {
    expect((await extract(html, 'title')).title).toBe("Tom & Jerry — 'quoted'");
  });

  it('decodes entities in the meta description', async () => {
    expect((await extract(html)).description).toBe('A & B <tag> "q" ©');
  });

  it('decodes entities in content and leaves unknown ones as text', async () => {
    expect((await extract(html)).content).toBe('5 < 6 && café … &NotAnEntity;');
  });
});

describe('raw-text elements', () => {
  it('drops a script whose body looks like HTML without breaking the page around it', async () => {
    const result = await extract(page({
      main: '<h1>Hi</h1><p>Before</p>'
        + '<script>if (a < b) { document.write("</p><div>x</div>") }</script>'
        + '<p>After</p>',
    }));
    expect(result.title).toBe('Hi');
    expect(result.content).toBe('Before\n\nAfter');
  });

  it('ignores JSON-LD in the head', async () => {
    const result = await extract(page({
      head: '<title>T</title><script type="application/ld+json">{"name":"<b>x</b>"}</script>',
      main: '<p>Body</p>',
    }), 'title');
    expect(result.title).toBe('T');
    expect(result.content).toBe('Body');
  });

  it('drops a style block with child selectors', async () => {
    const result = await extract(page({
      main: '<style>main > p:not(.x) { color: red }</style><p>Text</p>',
    }));
    expect(result.content).toBe('Text');
  });
});

describe('comments', () => {
  const html = page({
    head: '<title>Hi <!-- c --> there</title>',
    main: '<h1>Title<!-- hidden --></h1><p>A <!-- comment --> B</p>',
  });

  it('leaves comments out of the title', async () => {
    expect((await extract(html)).title).toBe('Title');
    expect((await extract(html, 'title')).title).toBe('Hi there');
  });

  it('leaves comments out of the content', async () => {
    expect((await extract(html)).content).toBe('A B');
  });
});

describe('stripped elements', () => {
  it('removes nav, .page-header, .no-llms and aria-hidden anchors', async () => {
    const result = await extract(page({
      main: '<nav><a href="/">Home</a></nav>'
        + '<div class=page-header>Header</div>'
        + '<a href="#sec" aria-hidden="true">#</a><h2 id="sec">Section</h2>'
        + '<p class="no-llms">Not for LLMs</p>'
        + '<p>Kept</p>',
    }));
    expect(result.content).toBe('## Section\n\nKept');
  });

  it('removes images, pictures and inline SVG, including the SVG title', async () => {
    const result = await extract(page({
      head: '<title>Real title</title>',
      main: '<picture><source srcset="a.avif"><img src="a.png" alt="Photo"></picture>'
        + '<img src="b.png" alt="Other">'
        + '<svg><title>icon</title><path d="M0"/></svg>'
        + '<p>Text</p>',
    }), 'title');
    expect(result.title).toBe('Real title');
    expect(result.content).toBe('Text');
  });

  it('keeps noscript text', async () => {
    const result = await extract(page({
      main: '<noscript><p>Enable JS</p></noscript><p>Text</p>',
    }));
    expect(result.content).toBe('Enable JS\n\nText');
  });

  it('keeps the text of the first duplicate attribute', async () => {
    const result = await extract(page({
      head: '<meta name="description" content="first" content="second"><title>T</title>',
      main: '<p class="no-llms" class="x">hidden</p><p>shown</p>',
    }));
    expect(result.description).toBe('first');
    expect(result.content).toBe('shown');
  });
});

describe('Astro output', () => {
  it('keeps island content and drops template contents', async () => {
    const result = await extract(page({
      main: '<astro-island uid="1" props="{&quot;a&quot;:[0,1]}"><button>Click</button></astro-island>'
        + '<template data-astro-template><p>tpl</p></template>'
        + '<p>End</p>',
    }));
    expect(result.content).toBe('Click\n\nEnd');
  });

  it('turns a Shiki code block into a fenced block with decoded text', async () => {
    const result = await extract(page({
      main: '<pre class="astro-code"><code><span>const x = a &lt; b;</span>\n'
        + '<span>  return "&lt;/main&gt;";</span></code></pre><p>after</p>',
    }));
    expect(result.content).toBe('```\nconst x = a < b;\n  return "</main>";\n```\n\nafter');
  });
});

describe('implied end tags', () => {
  it('closes p and li elements whose end tags are omitted', async () => {
    const result = await extract(page({
      main: '<p>One<ul><li>a<li>b</ul><p>Two<h2>Head</h2><p>Three',
    }));
    expect(result.content).toBe('One\n\n-   a\n-   b\n\nTwo\n\n## Head\n\nThree');
  });

  it('keeps headings nested inside other headings in order', async () => {
    const result = await extract(page({
      main: '<h1>Main</h1><h2>Sub<h3>Nested</h3></h2><p>x</p>',
    }));
    expect(result.title).toBe('Main');
    expect(result.content).toBe('## Sub\n\n### Nested\n\nx');
  });
});

describe('tables', () => {
  // Turndown core has no table support, so each cell becomes its own paragraph.
  // These tests are about not losing text; change the expected strings if table
  // conversion is added.

  it('keeps the text of a Markdown-rendered table', async () => {
    const result = await extract(page({
      main: '<table><thead><tr><th>Name</th><th>Value</th></tr></thead>'
        + '<tbody><tr><td>a</td><td>1</td></tr></tbody></table><p>after</p>',
    }));
    expect(result.content).toBe('Name\n\nValue\n\na\n\n1\n\nafter');
  });

  // node-html-parser 7 returned no content at all for the whole <main> when a
  // table left out these end tags; 9 keeps every cell and the text around it.
  it('keeps the whole page when a table omits </td> and </tr>', async () => {
    const result = await extract(page({
      main: '<p>before</p><table><tr><td>a<td>b<tr><td>c<td>d</table><p>after</p>',
    }));
    expect(result.content).toBe('before\n\na\n\nb\n\nc\n\nd\n\nafter');
  });

  it('keeps the whole page when a table omits </tr>', async () => {
    const result = await extract(page({
      main: '<p>before</p><table><tr><td>a</td><td>b</td><tr><td>c</td><td>d</td></table><p>after</p>',
    }));
    expect(result.content).toBe('before\n\na\n\nb\n\nc\n\nd\n\nafter');
  });

  it('keeps the whole page when a table omits </tr> and </thead>', async () => {
    const result = await extract(page({
      main: '<p>before</p><table><thead><tr><th>H</th><tbody><tr><td>x</td></tr></table><p>after</p>',
    }));
    expect(result.content).toBe('before\n\nH\n\nx\n\nafter');
  });
});
