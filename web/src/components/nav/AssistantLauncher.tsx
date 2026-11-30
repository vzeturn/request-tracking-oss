import { Link } from 'react-router-dom';
import { Icon } from '../Icon';
import '../../assistant.css';
import { tip } from '../../i18n';

// Pages that already have their own bottom input area (or are the chat itself): the launcher would sit on top of it.
const HIDDEN_ON = ['/chat', '/new', '/voice'];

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
