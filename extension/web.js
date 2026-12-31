// 反转X · 任意网页翻译：右键菜单 / 设置面板「翻译此页」注入。三种看法——只看中文（译文顶替原文）、
// 段落对照（原文一段、译文一段）、逐句对照（每句英文一行、这句的中文在下面一行）。
// 逐句对照：段落按句子切开（浏览器自带的 Intl.Segmenter），每句单独送翻，同一段的句子放在同一批里，模型能看到上下文。
// 段落译文和逐句译文是两个节点，各自用 CSS 按当前模式显示，来回切换不用重翻。
// 用哪个服务和模型翻译、对照用哪种方式，存在 chrome.storage（webService / webModel / webCompare），译文缓存按服务和模型分开。
// 只在用户点右键菜单时由后台注入（activeTab），不常驻任何网站。翻译请求走和 X 同一条后台长连接（同一服务链、同一份落盘缓存）。
(() => {
  if (window.__xbtw) return;

  // ---------------- 段落切分 ----------------
  // 行内标签：可以属于同一段话的。一个块元素的子孙全是行内内容，它就是一段（叶子块）；
  // 块里混着子块（比如 <li>文字<ul>…</ul></li>）时，把连续的行内内容当一段，译文插在这段后面。
  const INLINE = new Set('A ABBR B BDI BDO BR CITE CODE DATA DFN EM FONT I IMG KBD LABEL MARK Q S SAMP SMALL SPAN STRONG SUB SUP TIME U VAR WBR DEL INS SVG BUTTON INPUT PICTURE'.split(' '));
  // 没有可译文字、也不影响「是不是一段话」的：直接略过
  const NO_TEXT = new Set('SCRIPT STYLE NOSCRIPT TEMPLATE SVG IMG PICTURE VIDEO AUDIO CANVAS IFRAME OBJECT EMBED BR WBR INPUT BUTTON SELECT TEXTAREA MATH HEAD LINK META'.split(' '));
  // 整块不碰：代码块、导航菜单、可编辑区、标了不翻译的、隐藏的
  const SKIP_BLOCK = 'pre, nav, [role="navigation"], [role="menu"], [role="menubar"], [role="toolbar"], [contenteditable=""], [contenteditable="true"], [aria-hidden="true"], [hidden]';
  const SKIP_ANY = '[translate="no"], .notranslate';
  const BTN = 'a, button, [role="button"], [role="tab"], [role="link"], [role="menuitem"]';
  // 别的翻译工具（沉浸式、Chrome 整页翻译）插进来的译文，以及 X 页面上反转X 自己的节点
  const FOREIGN = 'font.notranslate, .immersive-translate-target-wrapper, [data-immersive-translate-translation-element-mark], [data-xbt]';

  const units = []; // {el, nodes|null, anchor, text, links, key, state, tr}
  let leafUnit = new WeakMap(); // 叶子块元素 → unit
  let runUnit = new WeakMap(); // 混合块里一段行内内容的第一个节点 → unit

  // 返回 2＝没有文字（图标、图片、隐藏的），不影响段落；1＝带文字的行内内容；0＝块（会把段落切开）
  function scan(el, out) {
    if (el.dataset && el.dataset.xbtw) return 2;
    const tag = el.tagName;
    if (NO_TEXT.has(tag)) return 2;
    const inl = INLINE.has(tag);
    if (el.matches(FOREIGN)) return 2;
    if (el.matches(SKIP_BLOCK)) return inl ? 1 : (el.matches('pre, nav, [role="navigation"], [role="menu"], [role="menubar"], [role="toolbar"], [contenteditable=""], [contenteditable="true"]') ? 0 : 2);
    if (el.matches(SKIP_ANY)) return inl ? 1 : 0;
    const flags = [];
    let all = true;
    let text = false;
    for (const c of el.children) { const f = scan(c, out); flags.push(f); if (f === 0) all = false; else if (f === 1) text = true; }
    if (all) {
      if (!text) for (const n of el.childNodes) if (n.nodeType === 3 && n.nodeValue.trim()) { text = true; break; }
      if (!text) return 2; // 整棵子树没有文字（比如图标的外层 div）：当作不存在
      if (inl) return 1;
      out.push({ el, nodes: null });
      return 0;
    }
    // 混合块：按子节点切出连续的行内段
    let run = [];
    let k = 0;
    const close = () => {
      const real = run.filter((n) => (n.nodeType === 1 ? n.__xbtwF === 1 : n.nodeValue.trim()));
      // 只有一个元素的段（比如单独一个链接、一个 span）：当成它自己的一段，译文放进它里面，它被藏起来时译文跟着藏
      if (real.length === 1 && real[0].nodeType === 1) out.push({ el: real[0], nodes: null });
      else if (real.length) out.push({ el, nodes: run });
      run = [];
    };
    for (const n of el.childNodes) {
      if (n.nodeType === 3) run.push(n);
      else if (n.nodeType === 1) { const f = flags[k++]; if (f) { n.__xbtwF = f; run.push(n); } else close(); }
    }
    close();
    return 0;
  }

  // ---------------- 抽正文（链接换成 <a0>…</a0>） ----------------
  function extract(nodes) {
    const links = [];
    let s = '';
    const walk = (n) => {
      if (n.nodeType === 3) { s += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      if ((n.dataset && n.dataset.xbtw) || n.matches(FOREIGN) || n.matches('[aria-hidden="true"], [hidden]')) return;
      const tag = n.tagName;
      if (tag === 'BR') { s += '\u0001'; return; }
      if (NO_TEXT.has(tag)) return;
      // 读屏专用文字（sr-only，「(opens in a new window)」这类）：1 像素见方，屏幕上看不到，不送翻
      if (n.offsetWidth <= 1 && n.offsetHeight <= 1 && n.getClientRects().length) return;
      if (tag === 'A' && n.textContent.trim() && !n.querySelector('a')) {
        const i = links.length;
        links.push(n);
        s += `<a${i}>`;
        n.childNodes.forEach(walk);
        s += `</a${i}>`;
        return;
      }
      n.childNodes.forEach(walk);
    };
    nodes.forEach(walk);
    s = s.replace(/\s+/g, ' ').replace(/ ?\u0001 ?/g, '\n').trim();
    s = s.replace(/<a(\d+)>\s*<\/a\1>/g, ''); // 空链接
    return { text: s, links };
  }

  // 要不要翻成中文：中文为主的段落不动；纯数字、单个词不翻（按钮、标签、导航残片）
  const HAN = /[㐀-鿿豈-﫿]/g;
  const WORD = /[A-Za-zÀ-ɏ]{2,}/g;
  const OTHER = /[Ѐ-ӿ֐-ۿ฀-๿぀-ヿ가-힯]/g;
  const plain = (t) => t.replace(/<\/?a\d+>/g, '').replace(/https?:\/\/\S+/g, ' ');
  function wantZh(text) {
    const t = plain(text);
    const h = (t.match(HAN) || []).length;
    const w = (t.match(WORD) || []).length;
    const o = (t.match(OTHER) || []).length;
    if (h >= 2 && h >= w + o / 2) return false;
    return w >= 2 || o >= 3;
  }
  // 选中文字：中文为主翻成英文，其他翻成中文
  const isZh = (t) => { const p = plain(t); const h = (p.match(HAN) || []).length; return h >= 1 && h >= (p.match(WORD) || []).length; };

  // ---------------- 状态与样式 ----------------
  let active = false;
  let mode = 'bilingual'; // normal | bilingual（段落对照） | sentence（逐句对照） | off
  const root = document.documentElement;
  // 网页翻译的设置：对照方式、服务、模型（和设置页共用，改了马上生效）
  const cfg = { webCompare: 'sentence', webService: 'claudecode', webModel: 'haiku', webLastMode: 'compare' };
  const cfgReady = new Promise((res) => {
    try { chrome.storage.local.get(cfg, (v) => { Object.assign(cfg, v || {}); res(); }); } catch { res(); }
  });
  try {
    chrome.storage.onChanged.addListener((ch) => {
      const svcChanged = ('webService' in ch && ch.webService.newValue !== cfg.webService) || ('webModel' in ch && ch.webModel.newValue !== cfg.webModel);
      for (const k of Object.keys(cfg)) if (k in ch) cfg[k] = ch[k].newValue;
      if (!active) return;
      if (svcChanged) retranslate();
      if ('webCompare' in ch && (mode === 'bilingual' || mode === 'sentence')) setMode(compareMode());
      pill.update();
    });
  } catch {}
  const compareMode = () => (cfg.webCompare === 'paragraph' ? 'bilingual' : 'sentence');
  // 译文缓存的键带上服务和模型：换了模型就重翻，不会拿到别的模型的旧译文
  const pkey = (t) => 'web\u0001zh\u0001' + (cfg.webService ? cfg.webService + ':' + (cfg.webModel || '') : 'chain') + '\u0001' + t;
  const sentMode = () => mode === 'sentence';
  function setMode(m) {
    mode = m;
    root.classList.toggle('xbtw-normal', m === 'normal');
    root.classList.toggle('xbtw-sentence', m === 'sentence');
    root.classList.toggle('xbtw-off', m === 'off');
    if (m !== 'off') {
      const last = m === 'normal' ? 'normal' : 'compare';
      if (cfg.webLastMode !== last) { cfg.webLastMode = last; try { chrome.storage.local.set({ webLastMode: last }); } catch {} }
    }
    pill.update();
    if (m !== 'off') { units.forEach((u) => { if (u.seen) enqueue(u); }); scheduleFlush(); }
  }
  // 换了服务或模型：清掉已显示的译文，看得到的段落按新模型重翻
  function retranslate() {
    queue.clear();
    reqs.clear();
    inflight = 0;
    lastError = '';
    units.forEach((u) => { unrender(u); unrenderS(u); u.state = 'new'; u.sstate = 'new'; u.sents = null; u.tr = ''; });
    if (mode !== 'off') { units.forEach((u) => { if (u.seen) enqueue(u); }); scheduleFlush(); }
    pill.update();
  }

  // ---------------- 切句子 ----------------
  // 浏览器自带的分句能认出 Mr.、e.g.、3.5 这类不该断的地方。链接标记 <aN>…</aN> 不能被切开：没配对就接着并下一句
  const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('en', { granularity: 'sentence' }) : null;
  function splitSents(text) {
    if (!segmenter) return [text];
    const out = [];
    let buf = '';
    for (const { segment } of segmenter.segment(text)) {
      buf += segment;
      if ((buf.match(/<a\d+>/g) || []).length !== (buf.match(/<\/a\d+>/g) || []).length) continue;
      // 没有字母的碎片（单独的引号、括号、编号）并到前一句
      if (out.length && !/[A-Za-z\u00C0-\u024F\u0400-\u04FF]{2,}/.test(plain(buf))) out[out.length - 1] += ' ' + buf.trim();
      else if (buf.trim()) out.push(buf.trim());
      buf = '';
    }
    if (buf.trim()) out.push(buf.trim());
    return out.length ? out : [text];
  }

  const CSS = `
[data-xbtw="tr"]{display:block!important;margin:.3em 0 0!important;white-space:pre-line!important;min-width:0!important;max-width:100%!important;overflow-wrap:anywhere;}
[data-xbtw="tr"].xbtw-pending{opacity:.55;}
[data-xbtw="tr"] a{color:inherit;text-decoration:underline;text-underline-offset:2px;}
html.xbtw-off [data-xbtw="tr"]{display:none!important;}
html.xbtw-normal .xbtw-done{font-size:0!important;line-height:0!important;}
html.xbtw-normal .xbtw-done>:not([data-xbtw]){display:none!important;}
html.xbtw-normal .xbtw-done>[data-xbtw="tr"]{margin:0!important;font-size:var(--xbtw-fs)!important;line-height:var(--xbtw-lh)!important;}
html.xbtw-normal li.xbtw-done::marker{font-size:var(--xbtw-fs);}
html.xbtw-normal .xbtw-run-hide{display:none!important;}
html:not(.xbtw-normal) [data-xbtw="nt"]{display:none!important;}
html.xbtw-normal .xbtw-nhide{display:none!important;}
html:not(.xbtw-sentence) [data-xbtw="st"]{display:none!important;}
html.xbtw-sentence [data-xbtw="tr"]{display:none!important;}
html.xbtw-sentence .xbtw-shide{display:none!important;}
html.xbtw-sentence [data-xbtw="st"].xbtw-st-lite{display:block!important;margin:.3em 0 0!important;white-space:pre-line!important;min-width:0!important;max-width:100%!important;overflow-wrap:anywhere;}
[data-xbtw="nt"] a{color:inherit;}
[data-xbtw="st"] a{color:inherit;text-decoration:underline;text-underline-offset:2px;}
[data-xbtw="st"] .xbtw-pair{display:block!important;margin:0 0 .6em!important;}
[data-xbtw="st"] .xbtw-pair:last-child{margin-bottom:0!important;}
[data-xbtw="st"] .xbtw-so,[data-xbtw="st"] .xbtw-sz{display:block!important;}
[data-xbtw="st"] .xbtw-sz{opacity:.78;margin-top:.15em!important;}
[data-xbtw="st"] .xbtw-sz.xbtw-pending{opacity:.45;}
`;
  function injectStyle() {
    if (document.getElementById('xbtw-style')) return;
    const st = document.createElement('style');
    st.id = 'xbtw-style';
    st.dataset.xbtw = 'style';
    st.textContent = CSS;
    (document.head || root).append(st);
  }

  // ---------------- 渲染 ----------------
  function build(tr, links) {
    const frag = document.createDocumentFragment();
    const text = (s) => { s = s.replace(/<\s*\/?\s*a\s*\d+\s*>/gi, ''); if (s) frag.append(s); };
    const re = /<a(\d+)>([\s\S]*?)<\/a\1>/g;
    let last = 0;
    let m;
    while ((m = re.exec(tr))) {
      text(tr.slice(last, m.index));
      const a = links[+m[1]];
      if (a && a.href) {
        const c = document.createElement('a');
        c.href = a.href;
        if (a.target) c.target = a.target;
        if (a.rel) c.rel = a.rel;
        c.className = a.className;
        c.textContent = m[2].replace(/<\s*\/?\s*a\s*\d+\s*>/gi, '');
        frag.append(c);
      } else text(m[2]);
      last = re.lastIndex;
    }
    text(tr.slice(last));
    return frag;
  }

  // 正文段落（p、li、h1–h6…）换成译文时，不再把原文字号压成 0（有的网页用 ch / em 定宽，字号 0 会把段落压成一个字宽）：
  // 在原段落后面放一个同标签、同 class 的副本装译文，原段落藏起来，排版和原文一样。
  // 按钮、表格单元格、短的界面文字不做副本，按原来的方式处理
  const CLONE_TAGS = /^(P|LI|H[1-6]|BLOCKQUOTE|FIGCAPTION|DIV|DD|DT|SECTION|ARTICLE|ASIDE)$/;
  function cloneable(u) {
    if (u.clone !== undefined) return u.clone;
    u.clone = !u.nodes && CLONE_TAGS.test(u.el.tagName) && !u.el.closest(BTN + ', td, th') && (plain(u.text).match(/\S+/g) || []).length >= 4;
    return u.clone;
  }
  function makeClone(u, kind) {
    const o = document.createElement(u.el.tagName);
    o.className = [...u.el.classList].filter((c) => !c.startsWith('xbtw-')).join(' ');
    const st = u.el.getAttribute('style');
    if (st) o.setAttribute('style', st);
    if (u.el.getAttribute('dir')) o.setAttribute('dir', u.el.getAttribute('dir'));
    o.dataset.xbtw = kind;
    o.setAttribute('translate', 'no');
    o.classList.add('notranslate');
    u.el.after(o);
    return o;
  }

  function render(u, tr, pending) {
    // 只看中文：正文段落用副本显示译文
    if (!pending && cloneable(u)) {
      if (!u.nout || !u.nout.isConnected) u.nout = makeClone(u, 'nt');
      u.nout.textContent = '';
      u.nout.append(build(tr, u.links));
      u.el.classList.add('xbtw-nhide');
    }
    if (!u.out || !u.out.isConnected) {
      const o = document.createElement(u.nodes ? 'span' : 'font');
      o.dataset.xbtw = 'tr';
      o.setAttribute('translate', 'no');
      o.className = 'notranslate';
      if (u.nodes) {
        const last = u.nodes[u.nodes.length - 1];
        if (!last.isConnected || last.parentNode !== u.el) return;
        u.el.insertBefore(o, last.nextSibling);
      } else {
        // 只看中文模式要把原文字号压成 0，译文按原字号显示：先记下原来的字号和行高
        const cs = getComputedStyle(u.el);
        o.style.setProperty('--xbtw-fs', cs.fontSize);
        o.style.setProperty('--xbtw-lh', cs.lineHeight);
        u.el.append(o);
      }
      u.out = o;
    }
    u.out.textContent = '';
    u.out.append(build(tr, u.links));
    u.out.classList.toggle('xbtw-pending', !!pending);
    if (!pending) {
      if (u.nodes) u.nodes.forEach((n) => { if (n.nodeType === 1) n.classList.add('xbtw-run-hide'); });
      else if (!cloneable(u)) u.el.classList.add('xbtw-done');
    }
  }

  function unrender(u) {
    if (u.out) { u.out.remove(); u.out = null; }
    if (u.nout) { u.nout.remove(); u.nout = null; }
    if (!u.nodes) u.el.classList.remove('xbtw-nhide');
    if (u.nodes) u.nodes.forEach((n) => { if (n.nodeType === 1) n.classList.remove('xbtw-run-hide'); });
    else u.el.classList.remove('xbtw-done');
  }

  // 逐句对照：正文段落用副本显示，每句一对——英文一行，中文在下面一行；原段落藏起来（原文的加粗、斜体不保留，链接保留）。
  // 其他（按钮、表格、一段行内内容）原文不动，在后面接上逐句的中文，一句一行
  function renderS(u) {
    if (!u.sents || !u.sents.some((x) => x.tr || x.partial)) return;
    const full = cloneable(u);
    if (!u.sout || !u.sout.isConnected) {
      if (full) u.sout = makeClone(u, 'st');
      else {
        const o = document.createElement(u.nodes ? 'span' : 'font');
        o.dataset.xbtw = 'st';
        o.setAttribute('translate', 'no');
        o.className = 'notranslate xbtw-st-lite';
        if (u.nodes) {
          const last = u.nodes[u.nodes.length - 1];
          if (!last.isConnected || last.parentNode !== u.el) return;
          u.el.insertBefore(o, (u.out && u.out.parentNode === u.el ? u.out : last).nextSibling);
        } else u.el.append(o);
        u.sout = o;
      }
    }
    const o = u.sout;
    o.textContent = '';
    const zh = (x) => { const sz = document.createElement('span'); sz.className = 'xbtw-sz' + (x.tr ? '' : ' xbtw-pending'); sz.append(build(x.tr || x.partial, u.links)); return sz; };
    for (const x of u.sents) {
      const pair = document.createElement('span');
      pair.className = 'xbtw-pair';
      if (full) { const so = document.createElement('span'); so.className = 'xbtw-so'; so.append(build(x.text, u.links)); pair.append(so); }
      if (x.tr || x.partial) pair.append(zh(x));
      if (pair.childNodes.length) o.append(pair);
    }
    if (full) u.el.classList.add('xbtw-shide');
  }
  function unrenderS(u) {
    if (u.sout) { u.sout.remove(); u.sout = null; }
    if (!u.nodes) u.el.classList.remove('xbtw-shide');
  }

  // ---------------- 发现段落 ----------------
  const io = new IntersectionObserver((ents) => {
    for (const e of ents) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      (e.target.__xbtwUnits || []).forEach((u) => {
        // 读屏专用的隐藏文字（Skip to main content 这类 sr-only）、收起来的内容：屏幕上没面积，不翻
        const r = u.nodes ? runRect(u.nodes) : e.boundingClientRect;
        if (!r || r.width < 4 || r.height < 4) { u.state = 'tiny'; return; }
        u.seen = true;
        if (mode !== 'off') enqueue(u);
      });
    }
    scheduleFlush();
  }, { rootMargin: '900px 0px' });

  function runRect(nodes) {
    try {
      const rg = document.createRange();
      rg.setStartBefore(nodes[0]);
      rg.setEndAfter(nodes[nodes.length - 1]);
      return rg.getBoundingClientRect();
    } catch { return null; }
  }

  function discover() {
    if (!active || !document.body) return;
    const found = [];
    scan(document.body, found);
    for (const f of found) {
      const nodes = f.nodes || [...f.el.childNodes];
      const { text, links } = extract(nodes);
      if (text.length < 4 || !wantZh(text)) continue;
      // 按钮、导航链接里的短文字（Try ChatGPT、Log in、Learn more）不翻：意义不大，还会把按钮撑乱
      if ((plain(text).match(/\S+/g) || []).length <= 3 && (f.el.closest(BTN) || /^<a0>[\s\S]*<\/a0>$/.test(text))) continue;
      // 几个按钮、链接挨在一起的短文字（Contact sales  Try Claude）：整段都是链接，没有链接外的文字，也不翻
      if ((plain(text).match(/\S+/g) || []).length <= 6 && !text.replace(/<a(\d+)>[\s\S]*?<\/a\1>/g, '').trim()) continue;
      const map = f.nodes ? runUnit : leafUnit;
      const k = f.nodes ? f.nodes.find((n) => n.nodeType === 1 || n.nodeValue.trim()) : f.el;
      let u = map.get(k);
      if (u) {
        if (u.state === 'tiny') { u.state = 'new'; (f.el.__xbtwUnits = f.el.__xbtwUnits || []).push(u); io.observe(f.el); continue; }
        if (u.text === text) {
          // 页面重渲染把我们的译文节点弄丢了：用已有译文补回去，不再请求
          if (u.tr && (!u.out || !u.out.isConnected || (u.nout && !u.nout.isConnected))) { u.out = null; u.nout = null; render(u, u.tr); }
          if (u.sents && (!u.sout || !u.sout.isConnected)) { u.sout = null; renderS(u); }
          continue;
        }
        unrender(u); unrenderS(u); // 原文变了：重新翻
        Object.assign(u, { nodes: f.nodes, text, links, state: 'new', tr: '', sstate: 'new', sents: null, clone: undefined });
      } else {
        // 页面重渲染换了节点、我们上次插的译文还挂着：先清掉，免得出现两份
        if (f.nodes) { const nx = f.nodes[f.nodes.length - 1].nextSibling; if (nx && nx.dataset && nx.dataset.xbtw === 'tr') nx.remove(); }
        else f.el.querySelectorAll(':scope > [data-xbtw="tr"]').forEach((n) => n.remove());
        u = { el: f.el, nodes: f.nodes, text, links, state: 'new', tr: '', out: null, seen: false, sstate: 'new', sents: null, sout: null };
        map.set(k, u);
        units.push(u);
      }
      const hit = mem.get(pkey(text));
      if (hit !== undefined && !sentMode()) { u.state = hit ? 'done' : 'same'; u.tr = hit; if (hit) render(u, hit); continue; }
      (f.el.__xbtwUnits = f.el.__xbtwUnits || []).push(u);
      io.observe(f.el);
    }
    pill.update();
  }

  let scanTimer = 0;
  const mo = new MutationObserver((recs) => {
    // 只是我们自己插入/改动译文节点引起的变化，不重扫
    const ours = (n) => n.nodeType === 1 && n.dataset && n.dataset.xbtw;
    const inOurs = (n) => { const p = n.nodeType === 1 ? n : n.parentElement; return p && p.closest && p.closest('[data-xbtw]'); };
    if (recs.every((r) => inOurs(r.target) || (r.type === 'childList' && [...r.addedNodes, ...r.removedNodes].every(ours)) || (r.type === 'attributes'))) return;
    // 节流不防抖：页面一直在变（计时器、跑马灯）时也要定期重扫，不能一直往后推
    if (!scanTimer) scanTimer = setTimeout(() => { scanTimer = 0; discover(); }, 500);
  });

  // ---------------- 请求队列 ----------------
  const MAX_INFLIGHT = 6;
  const MAX_ITEMS = 16;
  const MAX_SENTS = 40; // 逐句对照：一条是一句，一批多放些
  const MAX_CHARS = 3000;
  const mem = new Map(); // 本页内存缓存：key → 译文
  const queue = new Map(); // key → [unit...]
  const reqs = new Map();
  let reqSeq = 0;
  let inflight = 0;
  let flushTimer = 0;
  let port = null;
  let lastError = '';

  // 队列里的每一项是一个「目标」：段落 {u, text} 或句子 {u, i, text}，同样的原文只送一次
  function addTarget(key, t) {
    const list = queue.get(key);
    if (list) list.push(t); else queue.set(key, [t]);
  }
  function enqueue(u) {
    if (sentMode()) return enqueueS(u);
    if (u.state !== 'new') return;
    const key = pkey(u.text);
    if (mem.has(key)) { u.tr = mem.get(key); u.state = u.tr ? 'done' : 'same'; if (u.tr) render(u, u.tr); return; }
    u.state = 'queued';
    addTarget(key, { u, text: u.text });
  }
  function enqueueS(u) {
    if (u.sstate !== 'new') return;
    if (!u.sents) u.sents = splitSents(u.text).map((t) => ({ text: t, tr: null, partial: '' }));
    let left = 0;
    u.sents.forEach((x, i) => {
      if (x.tr != null) return;
      const key = pkey(x.text);
      if (mem.has(key)) { x.tr = mem.get(key); return; }
      left++;
      addTarget(key, { u, i, text: x.text });
    });
    u.sstate = left ? 'queued' : 'done';
    renderS(u);
  }
  // 一个目标收到译文（pending：还在流式输出的半句）
  function apply(t, text, pending) {
    const u = t.u;
    if (t.i === undefined) {
      if (pending) { if (u.el.isConnected) render(u, text, true); return; }
      if (!text) { u.state = 'same'; if (u.out) unrender(u); return; }
      u.state = 'done'; u.tr = text;
      if (u.el.isConnected) render(u, text);
      return;
    }
    const x = u.sents && u.sents[t.i];
    if (!x) return;
    if (pending) x.partial = text; else { x.tr = text; x.partial = ''; }
    if (!pending && u.sents.every((y) => y.tr != null)) u.sstate = 'done';
    if (u.el.isConnected) renderS(u);
  }
  function fail(t) {
    const u = t.u;
    if (t.i === undefined) { u.state = 'failed'; if (u.out) unrender(u); return; }
    if (u.sents && u.sents[t.i]) u.sents[t.i].partial = '';
    u.sstate = 'failed';
    if (u.el.isConnected) renderS(u);
  }

  function getPort() {
    if (port) return port;
    port = chrome.runtime.connect({ name: 'xbt' });
    port.onMessage.addListener(onMsg);
    port.onDisconnect.addListener(() => {
      port = null;
      // 后台被回收：没回来的重新排队
      for (const b of reqs.values()) for (const it of b) if (!it.got) it.targets.forEach((t) => addTarget(it.key, t));
      reqs.clear();
      inflight = 0;
      scheduleFlush();
    });
    return port;
  }

  function scheduleFlush() { if (!flushTimer) flushTimer = setTimeout(flush, 30); }

  function flush() {
    flushTimer = 0;
    if (!active || mode === 'off') return;
    while (inflight < MAX_INFLIGHT && queue.size) {
      const batch = [];
      let chars = 0;
      const maxItems = sentMode() ? MAX_SENTS : MAX_ITEMS;
      for (const [key, ts] of queue) {
        const live = ts.filter((t) => t.u.el.isConnected);
        if (!live.length) { queue.delete(key); continue; }
        const len = live[0].text.length;
        if (batch.length && (batch.length >= maxItems || chars + len > MAX_CHARS)) break;
        queue.delete(key);
        batch.push({ key, text: live[0].text, targets: live, got: false });
        chars += len;
      }
      if (!batch.length) break;
      const req = ++reqSeq;
      reqs.set(req, batch);
      inflight++;
      try {
        getPort().postMessage({ type: 'batch', req, web: true, title: document.title.slice(0, 200), items: batch.map((b, i) => ({ id: i, key: b.key, to: 'zh', text: b.text })) });
      } catch (e) {
        reqs.delete(req);
        inflight--;
        if (!alive()) { pill.error('反转X刚更新过，刷新页面后再右键翻译'); return; }
        port = null;
        batch.forEach((b) => b.targets.forEach((t) => addTarget(b.key, t)));
        return scheduleFlush();
      }
    }
    pill.update();
  }

  function onMsg(m) {
    if (m.req && sel.req === m.req) return selMsg(m);
    const batch = reqs.get(m.req);
    if (!batch) return;
    if (m.type === 'partial' || m.type === 'item') {
      const b = batch[m.id];
      if (!b || b.got) return;
      if (m.type === 'item') {
        b.got = true;
        // 模型原样返回（人名、代码、作者栏这类没东西可译的）：不显示，免得原文旁边再重复一遍
        const tr = same(m.text, b.text) ? '' : m.text;
        mem.set(b.key, tr);
        b.targets.forEach((t) => apply(t, tr, false));
      } else {
        const t = m.text.replace(/<\/?a?\d*$/, '');
        b.targets.forEach((x) => apply(x, t, true));
      }
    } else if (m.type === 'done') {
      reqs.delete(m.req);
      inflight--;
      for (const b of batch) if (!b.got) b.targets.forEach(fail);
      if (m.error) lastError = m.error;
      scheduleFlush();
    }
    pill.update();
  }

  const norm = (t) => plain(t).replace(/[\s\u2060\u200b]+/g, '').toLowerCase();
  const same = (a, b) => norm(a) === norm(b);
  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };

  // ---------------- 右下角控制条 ----------------
  // 平时只有「译文 / 对照 / 原文」；点 ⋯ 展开高级选项：对照方式、用哪个模型翻译
  const pill = (() => {
    let host = null, sh = null, open = false, opts = null;
    const ensure = () => {
      if (host && host.isConnected) return;
      host = document.createElement('div');
      host.dataset.xbtw = 'pill';
      host.setAttribute('translate', 'no');
      host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
      sh = host.attachShadow({ mode: 'open' });
      sh.innerHTML = `<style>
        :host{font:600 12px/1 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
        .w{display:flex;flex-direction:column;align-items:flex-end;gap:8px}
        .p{display:flex;align-items:center;gap:6px;padding:5px 6px 5px 12px;border-radius:999px;background:#1A1A18;color:#fff;font:600 12px/1 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25);user-select:none}
        .n{color:#FFD23F;margin-right:2px;white-space:nowrap}
        .seg{display:flex;background:#33332F;border-radius:999px;padding:2px}
        .seg button{border:0;background:none;color:#BDB8AD;font:inherit;padding:5px 9px;border-radius:999px;cursor:pointer}
        .seg button[aria-pressed="true"]{background:#FFD23F;color:#1A1A18}
        .st{color:#BDB8AD;font-weight:400;min-width:0;white-space:nowrap}
        .st.err{color:#FF9B85}
        .x,.more{border:0;background:none;color:#BDB8AD;font:inherit;font-size:15px;cursor:pointer;padding:2px 6px;border-radius:999px}
        .more[aria-expanded="true"]{background:#33332F;color:#fff}
        .x:hover,.more:hover,.seg button:hover{color:#fff}
        .seg button[aria-pressed="true"]:hover{color:#1A1A18}
        .panel{width:300px;max-height:60vh;overflow:auto;box-sizing:border-box;background:#1A1A18;color:#fff;border-radius:16px;padding:12px 14px 6px;box-shadow:0 8px 28px rgba(0,0,0,.3);font:13px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
        .panel[hidden]{display:none}
        .h{color:#BDB8AD;font-size:12px;margin:0 0 7px}
        .chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
        .chips button{border:1px solid #44443F;background:none;color:#E8E4DA;font:inherit;font-size:12px;padding:4px 10px;border-radius:999px;cursor:pointer}
        .chips button:hover{border-color:#8A857A}
        .chips button[aria-pressed="true"]{background:#FFD23F;border-color:#FFD23F;color:#1A1A18;font-weight:600}
        .chips small{display:block;font-size:11px;color:#8A857A;font-weight:400}
        button:focus-visible{outline:2px solid #FFD23F;outline-offset:2px}
      </style><div class="w"><div class="panel" hidden>
        <div class="h">对照方式</div>
        <div class="chips" data-k="compare"><button data-v="sentence">逐句对照</button><button data-v="paragraph">段落对照</button></div>
        <div class="h">翻译模型</div>
        <div class="chips" data-k="model"></div>
      </div><div class="p"><span class="n">反转X</span><div class="seg"><button data-m="normal" title="只看中文">译文</button><button data-m="compare" title="中英对照">对照</button><button data-m="off" title="看原文">原文</button></div><span class="st"></span><button class="more" title="高级选项" aria-expanded="false">⋯</button><button class="x" title="关掉翻译，页面恢复原样">×</button></div></div>`;
      sh.querySelector('.seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.m === 'compare' ? compareMode() : b.dataset.m); });
      sh.querySelector('.x').addEventListener('click', stop);
      sh.querySelector('.more').addEventListener('click', () => toggle(!open));
      sh.querySelector('[data-k="compare"]').addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return;
        cfg.webCompare = b.dataset.v;
        try { chrome.storage.local.set({ webCompare: b.dataset.v }); } catch {}
        setMode(compareMode());
      });
      sh.querySelector('[data-k="model"]').addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b || !opts) return;
        const o = opts[+b.dataset.i];
        if (!o || (o.svc === cfg.webService && (o.model || '') === (cfg.webModel || ''))) return;
        try { chrome.storage.local.set({ webService: o.svc, webModel: o.model }); } catch {} // onChanged 里会重翻
      });
      host.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); toggle(false); } });
      (document.body || root).append(host);
    };
    function toggle(v) {
      open = v;
      sh.querySelector('.panel').hidden = !v;
      sh.querySelector('.more').setAttribute('aria-expanded', String(v));
      if (v) {
        drawOptions();
        try { chrome.runtime.sendMessage({ type: 'webOptions' }).then((r) => { if (Array.isArray(r)) { opts = r; drawOptions(); } }, () => {}); } catch {}
      }
    }
    function drawOptions() {
      sh.querySelectorAll('[data-k="compare"] button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === (cfg.webCompare === 'paragraph' ? 'paragraph' : 'sentence'))));
      const box = sh.querySelector('[data-k="model"]');
      box.textContent = '';
      for (const [i, o] of (opts || []).entries()) {
        const b = document.createElement('button');
        b.dataset.i = i;
        b.textContent = o.label;
        b.setAttribute('aria-pressed', String(o.svc === cfg.webService && (o.model || '') === (cfg.webModel || '')));
        box.append(b);
      }
      if (!opts) box.textContent = '…';
    }
    let errText = '';
    return {
      update() {
        if (!active) return;
        ensure();
        const cmp = mode === 'bilingual' || mode === 'sentence';
        sh.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.m === mode || (b.dataset.m === 'compare' && cmp))));
        if (open) drawOptions();
        const st = sh.querySelector('.st');
        const busy = queue.size + [...reqs.values()].reduce((n, b) => n + b.filter((x) => !x.got).length, 0);
        const done = sentMode() ? units.filter((u) => u.sstate === 'done' && u.sents && u.sents.some((x) => x.tr)).length : units.filter((u) => u.state === 'done').length;
        if (errText) { st.textContent = errText; st.className = 'st err'; return; }
        st.className = 'st';
        if (busy) st.textContent = `翻译中 ${busy}`;
        else if (!units.length) st.textContent = '这页没找到要翻的外文';
        else st.textContent = lastError ? '模型没连上，Google 顶上了' : `${done} 段`;
        st.title = lastError || '';
      },
      error(t) { errText = t; ensure(); this.update(); },
      remove() { if (host) host.remove(); host = null; open = false; },
    };
  })();

  function start(m) {
    if (!active) {
      active = true;
      injectStyle();
      discover();
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    setMode(m);
  }

  function stop() {
    active = false;
    mo.disconnect();
    io.disconnect();
    clearTimeout(scanTimer);
    scanTimer = 0;
    queue.clear();
    units.forEach((u) => { unrender(u); unrenderS(u); if (u.state !== 'done') u.state = 'new'; u.sstate = 'new'; u.sents = null; });
    units.length = 0;
    leafUnit = new WeakMap();
    runUnit = new WeakMap();
    root.classList.remove('xbtw-normal', 'xbtw-sentence', 'xbtw-off');
    pill.remove();
  }

  // ---------------- 选中文字：气泡 ----------------
  const sel = { req: 0, host: null, sh: null, text: '' };
  function selClose() { if (sel.host) sel.host.remove(); sel.host = null; sel.req = 0; }
  function selShow(text, kind) {
    const body = sel.sh && sel.sh.querySelector('.b');
    if (!body) return;
    body.textContent = text;
    body.className = 'b' + (kind ? ' ' + kind : '');
  }
  function selection(text) {
    text = (text || String(window.getSelection() || '')).trim();
    if (!text) return;
    selClose();
    const r = window.getSelection().rangeCount ? window.getSelection().getRangeAt(0).getBoundingClientRect() : null;
    const host = document.createElement('div');
    host.dataset.xbtw = 'bubble';
    host.setAttribute('translate', 'no');
    host.style.cssText = 'all:initial;position:absolute;z-index:2147483647;';
    const W = Math.min(440, window.innerWidth - 24);
    const left = r && r.width ? Math.max(12, Math.min(r.left, window.innerWidth - W - 12)) : (window.innerWidth - W) / 2;
    const top = r && r.height ? (r.bottom + 8 + 220 > window.innerHeight && r.top > 240 ? r.top - 8 : r.bottom + 8) : 80;
    const above = r && r.height && top < r.bottom;
    host.style.left = left + window.scrollX + 'px';
    host.style.top = top + window.scrollY + 'px';
    const sh = host.attachShadow({ mode: 'open' });
    sh.innerHTML = `<style>
      .c{box-sizing:border-box;width:${W}px;max-height:50vh;overflow:auto;background:#fff;color:#1A1A18;border:1.5px solid #1A1A18;border-radius:14px;box-shadow:0 8px 28px rgba(0,0,0,.18);padding:10px 12px 10px 14px;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;${above ? 'transform:translateY(-100%);' : ''}}
      .h{display:flex;justify-content:space-between;align-items:center;font:600 12px/1 -apple-system,"PingFang SC",sans-serif;color:#66625A;margin-bottom:6px}
      .h span{background:#FFD23F;color:#1A1A18;border-radius:5px;padding:3px 6px}
      .h button{border:0;background:none;color:#66625A;font:inherit;cursor:pointer;padding:2px 4px}
      .h button:hover{color:#1A1A18}
      .b{white-space:pre-wrap;word-break:break-word}
      .b.wait{color:#66625A}.b.err{color:#A1301A}
    </style><div class="c"><div class="h"><span>反转X</span><div><button class="cp">复制</button><button class="x">×</button></div></div><div class="b wait">翻译中…</div></div>`;
    sh.querySelector('.x').addEventListener('click', selClose);
    sh.querySelector('.cp').addEventListener('click', (e) => {
      const t = sh.querySelector('.b').textContent;
      navigator.clipboard.writeText(t).then(() => { e.target.textContent = '已复制'; }, () => {});
    });
    host.addEventListener('mousedown', (e) => e.stopPropagation());
    (document.body || root).append(host);
    sel.host = host;
    sel.sh = sh;
    sel.text = '';
    const to = isZh(text) ? 'en' : 'zh';
    const key = 'web\u0001' + to + '\u0001' + text.replace(/\s+/g, ' ');
    if (mem.has(key)) return selShow(mem.get(key));
    sel.req = 1e9 + (++reqSeq);
    sel.key = key;
    try {
      getPort().postMessage({ type: 'batch', req: sel.req, web: true, title: document.title.slice(0, 200), items: [{ id: 0, key, to, text: text.slice(0, 8000) }] });
    } catch {
      selShow(alive() ? '没连上反转X后台，再试一次' : '反转X刚更新过，刷新页面后再试', 'err');
    }
  }
  function selMsg(m) {
    if (m.type === 'partial') selShow(m.text);
    else if (m.type === 'item') { sel.text = m.text; mem.set(sel.key, m.text); selShow(m.text); }
    else if (m.type === 'done' && !sel.text) selShow(m.error || '没译出来', 'err');
  }
  document.addEventListener('mousedown', (e) => { if (sel.host && !e.composedPath().includes(sel.host)) selClose(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') selClose(); }, true);

  function toast(text) {
    const n = document.createElement('div');
    n.dataset.xbtw = 'toast';
    n.textContent = text;
    n.style.cssText = 'all:initial;position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;background:#1A1A18;color:#fff;padding:10px 16px;border-radius:12px;font:14px/1.45 -apple-system,"PingFang SC",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.28);';
    (document.body || root).append(n);
    setTimeout(() => n.remove(), 3500);
  }

  window.__xbtw = {
    // m：normal（只看中文）| compare（按设置的对照方式）| last（上次用的看法）| bilingual / sentence（老的调用方式）
    async run(m, selText) {
      if (selText !== undefined && m === 'selection') return selection(selText);
      if (/(^|\.)(x|twitter)\.com$/.test(location.hostname)) return toast('X 上反转X已经在自动翻译帖子，不用另外翻译整页');
      await cfgReady;
      if (m === 'last') m = cfg.webLastMode === 'normal' ? 'normal' : 'compare';
      start(m === 'normal' ? 'normal' : m === 'compare' ? compareMode() : m === 'sentence' ? 'sentence' : 'bilingual');
    },
  };
})();
