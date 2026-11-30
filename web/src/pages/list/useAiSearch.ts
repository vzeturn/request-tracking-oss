import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, type ParsedFilter } from '../../api';
import { errorText, useToast } from '../../components/ui';

/** What a sentence typed in the list's search box was turned into (RT-0518 A4); null while plain title search is used. */
export interface AiSearch { text: string; filter: ParsedFilter; terms: string[]; why: string }

/**
 * "Lọc bằng lời": asks the hub to read the sentence. A refusal or a failure is not an error for the person: the plain
 * keyword search stays on and `note` says why the AI was not used.
 */
export function useAiSearch() {
  const toast = useToast();
  const [ai, setAi] = useState<AiSearch | null>(null);
  const [note, setNote] = useState('');
  // Only the latest sentence may set the chips: a slower answer to an earlier one is dropped.
  const latest = useRef('');
  const mutation = useMutation({
    mutationFn: (text: string) => api.parseSearch(text).then((result) => ({ text, result })),
    onSuccess: ({ text, result }) => {
      if (text !== latest.current) return;
      if (result.ok) { setAi({ text, filter: result.filter, terms: result.terms, why: result.why }); setNote(''); }
      else { setAi(null); setNote(result.note); }
    },
    onError: (error, text) => {
      if (text !== latest.current) return;
      setAi(null); setNote(''); toast(errorText(error), true);
    },
  });
  return {
    ai, setAi, note,
    clear: () => { latest.current = ''; setAi(null); setNote(''); },
    run: (text: string) => { latest.current = text; mutation.mutate(text); }, pending: mutation.isPending,
  };
}
