'use client';

import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import type { ProjectPhoto } from '@/lib/procorePlannerPhotos';
import { newProjectReview, reviewWholeProject, type PhotoInventoryPage } from '@/lib/plannerProjectReview';
import { recommendProjectPost, type PhotoRecommendation } from '@/lib/plannerPhotoRecommendation';
import { createPhotoAnalyzer } from './analyzePhotos';
import { photoUrl, readJson } from './photos';
import styles from './planner.module.css';

type Project = { procoreProjectId: string; projectNumber: string | null; projectName: string };
const label = (p: Project) => [p.projectNumber, p.projectName].filter(Boolean).join(' · ');
function waitToResume(seconds: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = window.setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, seconds * 1000);
    signal.addEventListener('abort', stop, { once: true });
  });
}
export default function ProjectPhotos({ projectId, choose, onApply, onImport }: {
  projectId?: string; choose: (id: string, name: string) => boolean;
  onApply: (result: PhotoRecommendation) => void; onImport: () => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [query, setQuery] = useState('');
  const [retry, setRetry] = useState(0);
  const [listError, setListError] = useState(false);
  const review = useRef<ReturnType<typeof newProjectReview> | null>(null);
  const activeRun = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<'idle' | 'running' | 'paused' | 'done'>('idle');
  const [picks, setPicks] = useState<ProjectPhoto[]>([]);
  const [result, setResult] = useState<PhotoRecommendation | null>(null);
  const [message, setMessage] = useState('');
  const [searching, setSearching] = useState(!projectId);
  const project = projects.find(p => p.procoreProjectId === projectId);
  useEffect(() => () => { activeRun.current?.abort(); activeRun.current = null; }, []);
  useEffect(() => {
    let active = true;
    readJson<{projects: Project[]}>('/api/facebook-posts/projects').then(data => {
      if (active) { setProjects(data.projects); setListError(false); }
    }).catch(() => { if (active) setListError(true); });
    return () => { active = false; };
  }, [retry]);
  const term = query.toLowerCase().trim();
  const matches = term ? projects.filter(p => label(p).toLowerCase().includes(term) || p.procoreProjectId === term).slice(0, 10) : [];
  async function recommend() {
    if (!project || activeRun.current) return;
    const state = status === 'paused' && review.current ? review.current : newProjectReview();
    review.current = state;
    const controller = new AbortController();
    activeRun.current = controller;
    const { signal } = controller;
    setStatus('running'); setResult(null);
    const post = <T,>(body: object) => readJson<T>('/api/facebook-posts/project-photos', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, ...body }), signal,
    });
    let analyzer: ReturnType<typeof createPhotoAnalyzer> | undefined;
    try {
      analyzer = createPhotoAnalyzer(signal);
      for (;;) {
        try {
          await reviewWholeProject(state, {
            signal, progress: setMessage, analyze: analyzer.analyze,
            inventory: page => post<PhotoInventoryPage>({ mode: 'inventory', page }),
            importPhotos: (page, ids) => post<{ photos: ProjectPhoto[] }>({ mode: 'import', page, ids }),
          });
          break;
        } catch (error) {
          if (error.status !== 429) throw error;
          const seconds = Math.max(10, Number(error.retryAfter) || 30);
          setMessage(`Waiting for capacity. ${state.scores.length} photos reviewed. Retrying in ${seconds} seconds.`);
          await waitToResume(seconds, signal);
        }
      }
      signal.throwIfAborted();
      const suggestion = recommendProjectPost(project.projectName, state.scores);
      setResult(suggestion);
      setPicks(state.photos.filter(p => suggestion?.photoIds.includes(p.id)));
      setStatus('done');
      const summary = `Reviewed ${state.scores.length} project photos.${state.skipped ? ` Skipped ${state.skipped} unavailable or ineligible.` : ''}`;
      setMessage(suggestion ? summary : summary + ' No clear visual match. You can select photos in the library.');
      onImport();
    } catch (error) {
      if (activeRun.current !== controller) return;
      setStatus('paused');
      setMessage(`${signal.aborted ? 'Review paused.' : error.message} ${state.scores.length} photos reviewed.`);
    } finally {
      analyzer?.close();
      if (activeRun.current === controller) activeRun.current = null;
    }
  }
  return <section className={styles.projectPhotos} aria-label="Procore project photos">
    <h3>Procore project for this post</h3>
    {listError && <p role="alert">Could not load the project list. <button type="button" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
    {searching ? <><label htmlFor="search-planner-project">Find a project</label>
      <input id="search-planner-project" type="search" value={query} placeholder="Job number or project name" onChange={e => setQuery(e.target.value)} />
      {matches.length > 0 && <div className={styles.projectMatches}>{matches.map(p => <button type="button" key={p.procoreProjectId} onClick={() => {
        if (choose(p.procoreProjectId, p.projectName)) { setSearching(false); setQuery(''); }
      }}>{label(p)}</button>)}</div>}
      {term && projects.length > 0 && !matches.length && <small>No matching project.</small>}
      {project && <button type="button" onClick={() => setSearching(false)}>Keep {project.projectName}</button>}
    </> : <><div className={styles.row}><strong>{project ? label(project) : projectId}</strong>
      <button type="button" disabled={status === 'running'} onClick={() => setSearching(true)}>Change project</button></div>
      <p>Review the entire project photo library for a caption and up to three photos. Keep this page open during the review.</p>
      <div className={styles.actions}>{status === 'running'
        ? <button type="button" onClick={() => activeRun.current?.abort()}>Pause review</button>
        : <button type="button" disabled={!project} onClick={recommend}>{status === 'paused' ? 'Resume review' : 'Recommend from project photos'}</button>}</div>
    </>}
    <p role="status" className={styles.feedback}>{message}</p>
    {!searching && result && <div className={styles.suggestion}>
      <h3>Recommended post</h3><strong>{result.topic}</strong><p>{result.caption}</p>
      <div className={styles.picks}>{result.photoIds.map(id => {
        const photo = picks.find(p => p.id === id);
        return <figure key={id}><Image unoptimized width={150} height={100} src={photoUrl(id, true)} alt={photo?.name || 'Recommended project photo'} />
          {photo?.photoDate && <figcaption>{photo.photoDate}</figcaption>}</figure>;
      })}</div>
      <button type="button" onClick={() => { onApply(result); setResult(null); setMessage('Recommendation added to the draft. Review it and save the post.'); }}>Use caption and photos</button>
    </div>}
  </section>;
}
