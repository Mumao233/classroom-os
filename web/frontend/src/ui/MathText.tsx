import { memo, useLayoutEffect, useRef } from 'react';
import { mathParts } from '../domain/math-text';
import styles from './MathText.module.css';

const mathNS = 'http://www.w3.org/1998/Math/MathML';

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
      const buffer = document.createElement('span');
      temml.render(formula, buffer, {
        displayMode: display, wrap: 'none', throwOnError: true, trust: false,
        maxExpand: 300, maxSize: [12, 12], macros: {},
      });
      if (!buffer.querySelector('math')) return;
      for (const child of buffer.querySelectorAll('*')) {
        if (child.namespaceURI !== mathNS || child.localName === 'annotation-xml') return;
        for (const name of child.getAttributeNames()) {
          if (/^(?:on|href|src|id$|class$|style$)|:/i.test(name)) child.removeAttribute(name);
        }
      }
      node.replaceChildren(...buffer.childNodes);
    }).catch(() => { /* Source already visible, including when offline. */ });
    return () => { current = false; };
  }, [source, formula, display]);
  return <span ref={host} className={display ? styles.display : styles.inline} />;
});

export const MathText = memo(function MathText({ text }: { text: string }) {
  return <>{mathParts(text).map(({ source, formula, display }, index) => formula
    ? <Formula key={index} source={source} formula={formula} display={!!display}/> : source)}</>;
});
