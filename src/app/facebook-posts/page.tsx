'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { draftCaption, postAngles, postStatuses, shiftDay, validDay, weekStart, type FacebookPost } from '@/lib/facebookPosts';
import PhotoLibrary from './PhotoLibrary';
import ProjectPhotos from './ProjectPhotos';
import { downloadPost, readJson } from './photos';
import styles from './planner.module.css';

const todayEastern = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }).format(new Date());
const displayDay = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });
function blank(day: string): FacebookPost {
  return { id: crypto.randomUUID(), revision: 0, day, angle: 'Job update', topic: '', notes: '', caption: '', status: 'Draft', photoIds: [] };
}
const statusStyle = (s: FacebookPost['status']) => ({ Draft: styles.draft, Ready: styles.ready, Posted: styles.posted })[s];

export default function FacebookPostsPage() {
  const [week, setWeek] = useState(() => weekStart(todayEastern()));
  const [posts, setPosts] = useState<FacebookPost[]>([]);
  const [edit, setEdit] = useState(() => blank(todayEastern()));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [message, setMessage] = useState('');
  const [captionCandidate, setCaptionCandidate] = useState('');
  const [libraryVersion, setLibraryVersion] = useState(0);
  useEffect(() => {
    let active = true;
    readJson<{ posts: FacebookPost[] }>(`/api/facebook-posts?week=${week}`).then(data => {
      if (active) { setPosts(data.posts); setLoadError(''); }
    }).catch(error => { if (active) setLoadError(error.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [week, refresh]);
  useEffect(() => {
    if (!dirty && !busy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, busy]);
  function change<K extends keyof FacebookPost>(key: K, value: FacebookPost[K]) {
    setEdit(previous => ({ ...previous, [key]: value })); setDirty(true); setMessage(''); setCaptionCandidate('');
  }
  function open(post: FacebookPost) {
    if (dirty && !window.confirm('Discard unsaved edits and open this post?')) return false;
    setEdit(post); setDirty(false); setMessage(''); setCaptionCandidate(''); return true;
  }
  function goTo(day: string) {
    if (!validDay(day) || !open(blank(day))) return;
    if (weekStart(day) !== week) { setLoading(true); setWeek(weekStart(day)); setLoadError(''); }
  }
  async function save(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setMessage('');
    try {
      const saved = await readJson<FacebookPost>('/api/facebook-posts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(edit) });
      setDirty(false); setEdit(saved); setMessage('Post saved.'); setLoading(true);
      setWeek(weekStart(saved.day)); setRefresh(n => n + 1);
    } catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  }
  async function handoff(action: 'copy' | 'download') {
    setBusy(true);
    try {
      if (action === 'copy') { await navigator.clipboard.writeText(edit.caption); setMessage('Caption copied.'); }
      else { await downloadPost(edit); setMessage('Post downloaded. Unzip the file to use the photos and caption.'); }
    } catch (error) { setMessage(action === 'copy' ? 'Select the caption text and copy it manually.' : error.message); }
    finally { setBusy(false); }
  }
  const dayCount = new Set(posts.map(post => post.day)).size;
  const postedCount = posts.filter(post => post.status === 'Posted').length;
  return <main className={styles.workspace}>
    <header className={styles.header}><div><h1>Facebook posts</h1><p>Plan the week, gather job photos and write for the company Page.</p></div>
      <Link href="/help/facebook-posts">Info / Help</Link></header>
    <div className={styles.layout}>
      <aside className={styles.plan} aria-label="Weekly planner">
        <h2>Weekly planner</h2>
        <div className={styles.weekNav}>
          <button type="button" disabled={busy} aria-label="Previous week" onClick={() => goTo(shiftDay(week, -7))}>‹</button>
          <label>Week of <input aria-label="Week of" type="date" value={week} min="2000-01-01" max="2099-12-31" disabled={busy} onChange={e => goTo(e.target.value)} /></label>
          <button type="button" disabled={busy} aria-label="Next week" onClick={() => goTo(shiftDay(week, 7))}>›</button>
        </div>
        {loading ? <p>Loading week…</p> : loadError ? <p role="alert">{loadError}</p> : <>
          <p className={styles.goal}><strong>{dayCount}</strong> {dayCount === 1 ? 'day' : 'days'} planned <span>Weekly goal · 2–3 days</span></p>
          <div className={styles.agenda}>{Array.from({ length: 7 }, (_, i) => {
            const day = shiftDay(week, i);
            const entries = posts.filter(post => post.day === day);
            return <div className={styles.day} key={day}>
              <time dateTime={day}>{displayDay(day, { weekday: 'short' })}<b>{day.slice(-2)}</b></time>
              <div>{entries.map(post => <button type="button" key={post.id} className={styles.entry} aria-current={post.id === edit.id ? 'true' : undefined}
                disabled={busy} onClick={() => open(post)}><strong>{post.topic}</strong><span className={statusStyle(post.status)}>{post.status}</span></button>)}
                <button type="button" className={styles.add} aria-label={`New post for ${day}`} disabled={busy} onClick={() => open(blank(day))}>+ Add post</button></div>
            </div>;
          })}</div>
          <small>{postedCount} of {posts.length} posts marked posted</small>
        </>}
        <button type="button" className={styles.reload} disabled={loading || busy} onClick={() => { setLoading(true); setRefresh(n => n + 1); }}>Refresh week</button>
      </aside>
      <form onSubmit={save} className={styles.editor}>
        <div className={styles.row}><h2>{edit.revision ? 'Edit post' : 'New post'}</h2>
          <small>{dirty ? 'Unsaved changes' : edit.revision ? 'Saved' : displayDay(edit.day, { weekday: 'long', month: 'short', day: 'numeric' })}</small></div>
        <fieldset disabled={busy} className={styles.fields}>
          <div className={styles.pair}><label>Planned date<input type="date" required min="2000-01-01" max="2099-12-31" value={edit.day} onChange={e => change('day', e.target.value)} /></label>
            <div><label htmlFor="post-angle">Post type</label><select id="post-angle" value={edit.angle} onChange={e => change('angle', e.target.value as FacebookPost['angle'])}>{postAngles.map(angle => <option key={angle}>{angle}</option>)}</select></div></div>
          <ProjectPhotos key={edit.id + (edit.projectId || '') + edit.day} projectId={edit.projectId} onBusy={setBusy}
            choose={(id, name) => {
              if (id === edit.projectId) return true;
              if (edit.projectId && (edit.caption || edit.photoIds.length || edit.notes || edit.topic) && !window.confirm('Change projects and clear the draft text and photos for the previous job?')) return false;
              setEdit(previous => ({ ...previous, projectId: id, topic: (previous.projectId ? name : previous.topic || name).slice(0, 120),
                ...(previous.projectId ? { notes: '', caption: '', photoIds: [], status: 'Draft' } : {}) }));
              setDirty(true); setCaptionCandidate(''); setMessage(''); return true;
            }} onApply={suggestion => {
              setEdit(previous => ({ ...previous, ...suggestion, angle: 'Job update', status: 'Draft' }));
              setDirty(true); setCaptionCandidate(''); setMessage('');
            }} onImport={() => setLibraryVersion(n => n + 1)} />
          <label>Topic<input required maxLength={120} value={edit.topic} placeholder="e.g. Broom finish on the new walkway" onChange={e => change('topic', e.target.value)} /></label>
          <label>Details to include<textarea rows={2} maxLength={1500} value={edit.notes} placeholder="What should people know about the work or crew?" onChange={e => change('notes', e.target.value)} /></label>
          <PhotoLibrary key={(edit.projectId || '') + ':' + libraryVersion} projectId={edit.projectId} selected={edit.photoIds} onSelect={ids => change('photoIds', ids)} busy={busy} onBusy={setBusy} />
          <div className={styles.captionHead}><label htmlFor="fb-caption">Facebook caption</label>
            <button type="button" disabled={!edit.topic.trim()} onClick={() => {
              const suggested = draftCaption(edit.angle, edit.topic, edit.notes);
              if (edit.caption.trim() && edit.caption !== suggested) setCaptionCandidate(suggested);
              else change('caption', suggested);
            }}>Draft caption from details</button></div>
          {captionCandidate && <div className={styles.suggestion}><b>Suggested caption</b><p>{captionCandidate}</p>
            <button type="button" onClick={() => change('caption', captionCandidate)}>Use this caption</button>{' '}
            <button type="button" onClick={() => setCaptionCandidate('')}>Keep current caption</button></div>}
          <textarea id="fb-caption" rows={5} maxLength={5000} required={edit.status !== 'Draft'} value={edit.caption} onChange={e => change('caption', e.target.value)} />
          <div className={styles.saveRow}><div><label htmlFor="post-status">Status</label><select id="post-status" value={edit.status} onChange={e => change('status', e.target.value as FacebookPost['status'])}>{postStatuses.map(status => <option key={status}>{status}</option>)}</select></div>
            <button type="submit" className={styles.primary} disabled={!edit.topic.trim() || (!dirty && edit.revision > 0)}>Save post</button></div>
        </fieldset>
        <section className={styles.handoff}><h3>Publish on Facebook</h3>
          <p>Copy the caption and download the photos. Select the company Page in Meta Business Suite to publish or schedule.</p>
          <div className={styles.actions}><button type="button" disabled={busy || !edit.caption.trim()} onClick={() => handoff('copy')}>Copy caption</button>
            <button type="button" disabled={busy || (!edit.caption.trim() && !edit.photoIds.length)} onClick={() => handoff('download')}>Download post (.zip)</button>
            <a href="https://business.facebook.com/latest/home" target="_blank" rel="noreferrer">Open Meta Business Suite ↗</a></div>
        </section><p className={styles.feedback} role="status">{message}</p>
      </form>
    </div>
  </main>;
}
