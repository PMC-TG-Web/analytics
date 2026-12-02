'use client';

import { useState, type FormEvent } from 'react';

type Props = {
  label: string;
  title: string;
  disabled?: boolean;
  allowNegative?: boolean;
  className?: string;
  onSubmit: (amount: number) => Promise<boolean>;
};

// A compact button that opens a whole-number field in place, used for game awards and adjustments.
export default function AmountButton({ label, title, disabled, allowNegative, className, onSubmit }: Props) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const amount = Number(value);
  const valid = value.trim() !== '' && Number.isSafeInteger(amount) && (allowNegative ? amount !== 0 : amount > 0);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    if (await onSubmit(amount)) { setOpen(false); setValue(''); }
  };

  if (!open) {
    return <button type="button" title={title} disabled={disabled} onClick={() => setOpen(true)}
      className={className || 'rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40'}>{label}</button>;
  }
  return <form onSubmit={submit} className="flex items-center justify-center gap-1">
    <input autoFocus aria-label={title} type="number" step={1} min={allowNegative ? undefined : 1} value={value}
      onChange={event => setValue(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}
      placeholder={allowNegative ? '±' : 'Bucks'} className="w-20 rounded-md border border-slate-300 px-2 py-1 text-sm" />
    <button type="submit" aria-label="Save" disabled={!valid || disabled} className="rounded-md bg-emerald-600 px-2 py-1 text-xs font-bold text-white disabled:opacity-40">✓</button>
    <button type="button" aria-label="Cancel" onClick={() => setOpen(false)} className="rounded-md bg-slate-200 px-2 py-1 text-xs font-bold text-slate-700">✕</button>
  </form>;
}
