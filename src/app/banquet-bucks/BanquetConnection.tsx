import type { useBanquetBucks } from './useBanquetBucks';
import styles from './BanquetBucks.module.css';

type Props = ReturnType<typeof useBanquetBucks>['connection'];

export default function BanquetConnection({ view, pageReady, syncing, discard }: Props) {
  if (!view) return null;
  const count = view.pending.length;
  const time = new Date(view.syncedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  let status = 'Online · Offline backup unavailable';
  if (view.account) status = pageReady ? 'Online · Ready offline' : 'Online · Backup saved · Keep this tab open';
  if (!view.online) status = `Offline · Last sync ${time}`;
  if (syncing) status = 'Syncing';
  if (view.conflict) status = view.online ? 'Online · Sync paused' : 'Offline · Sync paused';
  return <div className={styles.connection}>
    <span role="status" className={view.online && !view.conflict && view.account ? styles.connected : styles.disconnected}>
      {status}{count > 0 && ` · ${count} pending on this device`}
    </span>
    {view.conflict && <details className={styles.conflict}>
      <summary>Review pending changes</summary>
      <p>{view.conflict}</p>
      <ol>{view.pending.map(change => <li key={change.id}>{change.description}</li>)}</ol>
      <p>Record these changes before loading the server copy. Check which ones still need to be entered.</p>
      <button type="button" className={`${styles.button} ${styles.red}`} disabled={!view.online}
        onClick={() => {
          if (confirm(`Discard ${count} pending changes on this device for ${view.state.year} and load the server copy?`)) discard();
        }}>Discard pending changes and reload</button>
    </details>}
  </div>;
}
