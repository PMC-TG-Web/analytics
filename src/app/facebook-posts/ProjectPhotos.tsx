'use client';

import Image from 'next/image';
import { useEffect, useState } from 'react';
import type { ProjectPhotoBatch } from '@/lib/procorePlannerPhotos';
import { recommendProjectPost, type PhotoRecommendation } from '@/lib/plannerPhotoRecommendation';
import { analyzePhotos } from './analyzePhotos';
import { photoUrl, readJson } from './photos';
import styles from './planner.module.css';

type Project = { procoreProjectId: string; projectNumber: string | null; projectName: string };
const label = (p: Project) => [p.projectNumber, p.projectName].filter(Boolean).join(' · ');
export default function ProjectPhotos({ projectId, choose, onBusy, onApply, onImport }: {
  projectId?: string; choose: (id: string, name: string) => boolean; onBusy: (busy: boolean) => void;
  onApply: (result: PhotoRecommendation) => void; onImport: () => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [query, setQuery] = useState('');
  const [retry, setRetry] = useState(0);
  const [listError, setListError] = useState(false);
  const [page, setPage] = useState(1);
  const [batch, setBatch] = useState<ProjectPhotoBatch | null>(null);
  const [result, setResult] = useState<PhotoRecommendation | null>(null);
  const [message, setMessage] = useState('');
  const [searching, setSearching] = useState(!projectId);
  const project = projects.find(p => p.procoreProjectId === projectId);
  useEffect(() => {
    let active = true;
    readJson<{projects: Project[]}>('/api/facebook-posts/projects').then(data => {
      if (active) { setProjects(data.projects); setListError(false); }
    }).catch(() => { if (active) setListError(true); });
    return () => { active = false; };
  }, [retry]);
  const term = query.toLowerCase().trim();
  const matches = term ? projects.filter(p => label(p).toLowerCase().includes(term) || p.procoreProjectId === term).slice(0, 10) : [];
  async function recommend(targetPage: number) {
    if (!project) return;
    onBusy(true); setResult(null); setBatch(null); setMessage('Reading project photos from Procore…');
    try {
      const photos = await readJson<ProjectPhotoBatch>('/api/facebook-posts/project-photos', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, page: targetPage }),
      });
      setPage(targetPage); setBatch(photos);
      if (!photos.photos.length) {
        setMessage(photos.skipped ? 'This group has no readable, non-private photos.' : 'No more project photos were found.'); return;
      }
      onImport(); setMessage('Loading the visual model…');
      const scores = await analyzePhotos(photos.photos.map(p => p.id), n => setMessage(`Reviewing photo ${n} of ${photos.photos.length}…`));
      const suggestion = recommendProjectPost(project.projectName, scores);
      setResult(suggestion);
      setMessage(suggestion ? '' : 'These photos did not show a clear subject match. Try another group or select pictures in the library.');
    } catch (error) { setMessage(error.message); }
    finally { onBusy(false); }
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
      <button type="button" onClick={() => setSearching(true)}>Change project</button></div>
      <p>Review six recent photos at a time and suggest a caption for the strongest visual match.</p>
      <div className={styles.actions}><button type="button" disabled={!project} onClick={() => recommend(1)}>Recommend from project photos</button>
        {batch && page > 1 && <button type="button" onClick={() => recommend(page - 1)}>Newer photos</button>}
        {batch?.hasMore && <button type="button" onClick={() => recommend(page + 1)}>Older project photos</button>}</div>
    </>}
    {!searching && batch && <small>{batch.savedOnly ? 'Procore is busy. Using saved project photos.' : `${batch.photos.length} project photos in group ${page}`}{batch.skipped ? ` · ${batch.skipped} unavailable` : ''}</small>}
    <p role="status" className={styles.feedback}>{message}</p>
    {!searching && result && batch && <div className={styles.suggestion}>
      <h3>Recommended post</h3><strong>{result.topic}</strong><p>{result.caption}</p>
      <div className={styles.picks}>{result.photoIds.map(id => {
        const photo = batch.photos.find(p => p.id === id);
        return <figure key={id}><Image unoptimized width={150} height={100} src={photoUrl(id, true)} alt={photo?.name || 'Recommended project photo'} />
          {photo?.photoDate && <figcaption>{photo.photoDate}</figcaption>}</figure>;
      })}</div>
      <button type="button" onClick={() => { onApply(result); setResult(null); setMessage('Recommendation added to the draft. Review it and save the post.'); }}>Use caption and photos</button>
    </div>}
  </section>;
}
