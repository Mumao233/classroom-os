import { createRoot } from 'react-dom/client';
import '../styles/global.css';
import TextApp from './App';

const root = document.getElementById('root');
if (root && document.querySelector('meta[name="classroom-access"]')?.getAttribute('content') === 'text-only') {
  createRoot(root).render(<TextApp />);
}
