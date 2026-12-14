import styles from './Wordmark.module.css';

/** The second character is the artwork from jian.svg, without its app-icon tile. */
export function Wordmark() {
  return <strong className={styles.wordmark} role="img" aria-label="课间">
    <span aria-hidden="true">课</span>
    <svg data-testid="jian-mark" aria-hidden="true" viewBox="18 18 92 92" width="1em" height="1em" fill="currentColor">
      <path d="M43 23h49q12 0 12 12v60q0 11-11 11H81V95h8q3 0 3-3V37q0-3-3-3H43Z"/>
      <path d="M24 43h12v62H24Z"/>
      <path fillRule="evenodd" d="M51 46h26q5 0 5 5v31q0 5-5 5H51q-5 0-5-5V51q0-5 5-5Zm5 9v7h16v-7Zm0 16v7h16v-7Z"/>
      <circle cx="29.5" cy="28.5" r="7.8" fill="#ff4c25"/>
    </svg>
  </strong>;
}
