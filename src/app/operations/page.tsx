import OperationsDashboard from './OperationsDashboard';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Concrete operations | PMC' };

export default function OperationsPage() {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  return <OperationsDashboard today={today} />;
}
