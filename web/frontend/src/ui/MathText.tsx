import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { mathParts } from '../domain/math-text';
import styles from './MathText.module.css';

const mathNS = 'http://www.w3.org/1998/Math/MathML';
const mathTags = new Set(('math mrow mi mn mo mtext mspace ms mfrac msqrt mroot mstyle merror ' +
  'mpadded mphantom mfenced menclose msub msup msubsup munder mover munderover mmultiscripts ' +
  'mprescripts none mtable mtr mtd').split(' '));

// Never parse user text as HTML. Render off-DOM, accept only inert MathML
// and leave the original source readable if a formula is unsupported.
const Formula = memo(function Formula({ source, formula, display }: {
  source: string; formula: string; display: boolean;
}) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = host.current!;
    node.textContent = source;
    let current = true;
    void import('../vendor/temml/temml.min.mjs').then(({ default: temml }) => {
      if (!current) return;
      // The DOM renderer assumes every MathML node implements .style, even
      // for a simple display fraction. Parse the generated XML in isolation
      // and import only checked MathML, without attaching HTML or CSS.
      const xml = temml.renderToString(formula, {
        xml: true,
        displayMode: display, wrap: 'none', throwOnError: true, trust: false,
        maxExpand: 300, maxSize: [12, 12], macros: {},
      });
      if (xml.length > 256_000 || !xml.startsWith('<math ') || xml.includes('<!')) return;
      const buffer = new DOMParser().parseFromString(xml, 'application/xml');
      if (buffer.documentElement.localName !== 'math') return;
      for (const child of buffer.querySelectorAll('*')) {
        if (child.namespaceURI !== mathNS || !mathTags.has(child.localName)) return;
        for (const name of child.getAttributeNames()) {
          if (/^(?:on|href|src|id$|class$|style$|xmlns)|:/i.test(name)) child.removeAttribute(name);
        }
      }
      node.replaceChildren(document.importNode(buffer.documentElement, true));
    }).catch(() => { /* Source already visible, including when offline. */ });
    return () => { current = false; };
  }, [source, formula, display]);
  return <span ref={host} className={display ? styles.display : styles.inline} />;
});

export const MathText = memo(function MathText({ text, allowSource }: { text: string; allowSource?: boolean }) {
  const parts = useMemo(() => mathParts(text), [text]);
  const [raw, setRaw] = useState(false);
  const canToggle = allowSource && parts.some(part => part.formula);
  return <>
    {canToggle && raw ? <span>{text}</span> : parts.map(({ source, formula, display }, index) => formula
      ? <Formula key={index} source={source} formula={formula} display={!!display}/> : source)}
    {canToggle && <button className={styles.source} type="button" onClick={() => setRaw(!raw)}>
      {raw ? '显示排版' : '查看 LaTeX 原文'}
    </button>}
  </>;
});
