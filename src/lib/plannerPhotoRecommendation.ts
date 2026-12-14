import subjects from './plannerPhotoSubjects.json' with { type: 'json' };

export type PhotoScores = { id: string; scores: number[]; embedding: number[] };
export type PhotoRecommendation = { topic: string; caption: string; photoIds: string[] };

/** Rank visually supported subjects, then choose distinct photos of the winning subject. */
export function recommendProjectPost(project: string, results: PhotoScores[]): PhotoRecommendation | null {
  const candidates = results.flatMap(row => {
    if (row.scores.length !== subjects.length || !row.scores.every(Number.isFinite)) return [];
    const ranked = row.scores.map((score, index) => ({ score, index })).sort((a, b) => b.score - a.score);
    const [best, next] = ranked;
    if (subjects[best.index].exclude || best.score < 0.27 || best.score - next.score < 0.009) return [];
    return [{ row, subject: best.index, confidence: best.score - next.score }];
  });
  const themes = new Map<number, number>();
  for (const item of candidates) themes.set(item.subject, (themes.get(item.subject) || 0) + Math.min(0.1, item.confidence));
  const winner = [...themes].sort((a, b) => b[1] - a[1])[0];
  if (!winner) return null;
  const theme = subjects[winner[0]];
  const chosen: PhotoScores[] = [];
  for (const { row } of candidates.filter(c => c.subject === winner[0]).sort((a, b) => b.confidence - a.confidence)) {
    if (chosen.some(p => p.id === row.id || p.embedding.reduce((sum, v, i) => sum + v * row.embedding[i], 0) > 0.985)) continue;
    chosen.push(row);
    if (chosen.length === 3) break;
  }
  return { topic: theme.title, caption: theme.caption.replace('{project}', () => project), photoIds: chosen.map(row => row.id) };
}
