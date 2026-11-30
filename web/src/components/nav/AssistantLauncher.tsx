import { Link } from 'react-router-dom';
import { Icon } from '../Icon';
import '../../assistant.css';
import { tip } from '../../i18n';

// The chat itself, and the old intake paths that redirect to it (RT-1690): the launcher would sit on top of the input.
const HIDDEN_ON = ['/chat', '/new', '/voice', '/documents'];

export function AssistantLauncher({ pathname }: { pathname: string }) {
  if (pathname.endsWith('/edit')) return null;
  if (HIDDEN_ON.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return null;
  return (
    <Link
      to="/chat"
      className="assistant-launcher"
      aria-label="Mở trợ lý tạo yêu cầu bằng chat"
      data-tip={tip('nav.assistant')}
    >
      <Icon name="assistant" size={26} />
    </Link>
  );
}
