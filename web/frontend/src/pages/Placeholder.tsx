import { Link } from 'react-router';
import styles from '../app/Shell.module.css';

export function Placeholder({ title, detail }: { title: string; detail: string }) {
  return <main id="main-content" className={styles.page} tabIndex={-1}>
    <div className={styles.pageHeading}><div><p className={styles.eyebrow}>CLASSROOM OS</p><h1>{title}</h1><p>{detail}</p></div></div>
    <section className={`${styles.panel} ${styles.placeholder}`}>
      <span className={styles.placeholderIcon} aria-hidden="true">✳</span>
      <h2>这里暂时没有内容</h2><p>该页面不存在，或在此版本中尚未开放。</p>
      <Link className={styles.secondaryButton} to="/dashboard">返回首页</Link>
    </section>
  </main>;
}
