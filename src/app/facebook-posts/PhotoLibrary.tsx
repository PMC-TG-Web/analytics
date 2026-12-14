'use client';

import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { maxPhotos, type PhotoInfo } from '@/lib/facebookPosts';
import { photoUrl, readJson, uploadCopy } from './photos';
import styles from './planner.module.css';

type LibraryPage = { photos: PhotoInfo[]; next: string | null };
export default function PhotoLibrary({ projectId, selected, onSelect, busy, onBusy }: {
  projectId?: string;
  selected: string[]; onSelect: (ids: string[]) => void; busy: boolean; onBusy: (busy: boolean) => void;
}) {
  const [library, setLibrary] = useState<PhotoInfo[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [retry, setRetry] = useState(0);
  const [initialError, setInitialError] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const libraryUrl = '/api/facebook-posts/photos?' + (projectId ? new URLSearchParams({ projectId }).toString() : '');
  useEffect(() => {
    let active = true;
    readJson<LibraryPage>(libraryUrl).then(page => {
      if (active) { setLibrary(page.photos); setNext(page.next); setInitialError(false); setMessage(''); }
    }).catch(error => { if (active) { setMessage(error.message); setInitialError(true); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [retry, libraryUrl]);

  async function upload(files: File[]) {
    if (!files.length) return;
    onBusy(true);
    const ids = [...selected];
    const failures: string[] = [];
    try {
      for (const [i, file] of files.entries()) {
        setMessage(`Uploading ${i + 1} of ${files.length}…`);
        try {
          const body = await uploadCopy(file);
          const name = file.name.replace(/\.[^.]+$/, '');
          const photo = await readJson<PhotoInfo>(`/api/facebook-posts/photos?name=${encodeURIComponent(name)}`, {
            method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body,
          });
          setLibrary(previous => [photo, ...previous.filter(item => item.id !== photo.id)]);
          if (!ids.includes(photo.id) && ids.length < maxPhotos) ids.push(photo.id);
        } catch (error) { failures.push(`${file.name} (${error instanceof Error ? error.message : 'upload failed'})`); }
      }
      if (ids.length !== selected.length) onSelect(ids);
      setMessage(failures.length ? `Could not add ${failures.join(', ')}. Try a JPEG, PNG or WebP copy.`
        : `Photos saved to the library. ${ids.length} selected for this post.`);
    } finally { onBusy(false); }
  }
  async function older() {
    setLoading(true);
    try {
      const page = await readJson<LibraryPage>(`${libraryUrl}&after=${next}`);
      setLibrary(previous => [...previous, ...page.photos.filter(photo => !previous.some(p => p.id === photo.id))]);
      setNext(page.next);
    } catch (error) { setMessage(error.message); }
    finally { setLoading(false); }
  }
  function toggle(id: string) {
    if (selected.includes(id)) onSelect(selected.filter(value => value !== id));
    else if (selected.length < maxPhotos) onSelect([...selected, id]);
  }
  const photos = [...selected.map((id, i) => library.find(p => p.id === id) || { id, name: `Selected photo ${i + 1}` }),
    ...library.filter(p => !selected.includes(p.id))];
  return <section className={styles.library} aria-label="Photo library">
    <div className={styles.row}><div><h3>Photo library</h3><small>{selected.length} of {maxPhotos} selected · Shared with the team</small></div>
      <button type="button" disabled={busy || loading} onClick={() => picker.current?.click()}>Upload photos</button>
      <input ref={picker} type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" multiple hidden onChange={e => {
        const files = Array.from(e.target.files || []); e.target.value = ''; void upload(files);
      }} />
    </div>
    {photos.length > 0 && <div className={styles.photos}>{photos.map(p => {
      const order = selected.indexOf(p.id);
      return <button type="button" className={styles.photo} aria-pressed={order >= 0} aria-label={`${order >= 0 ? 'Remove' : 'Select'} ${p.name}`} key={p.id}
        disabled={busy || (order < 0 && selected.length >= maxPhotos)} onClick={() => toggle(p.id)}>
        <Image unoptimized width={150} height={102} src={photoUrl(p.id, true)} alt={p.name} />
        {order >= 0 && <b>{order + 1}</b>}<span>{p.name}</span></button>;
    })}</div>}
    {loading && <small>Loading photos…</small>}
    {!photos.length && !loading && !initialError && <p className={styles.empty}>Upload jobsite or crew photos here. You can use them in any post.</p>}
    {next && <button type="button" disabled={busy || loading} onClick={older}>Older photos</button>}
    {initialError && <button type="button" onClick={() => { setLoading(true); setRetry(n => n + 1); }}>Reload library</button>}
    <p role="status" className={styles.feedback}>{message}</p>
  </section>;
}
