/** When somebody speaks in a file. The server finds that out once. */
import { useEffect } from "react";
import { create } from "zustand";
import { getSound } from "./api";
import { isUploading } from "./player";
import type { Span } from "./timeline";

const useVoices = create<Record<string, Span[]>>(() => ({}));
const asked = new Set<string>();

export function useSpoken(files: string[]): Record<string, Span[]> {
  const wanted = [...new Set(files)].filter((id) => !isUploading(id)).sort().join(" ");
  useEffect(() => {
    for (const id of wanted.split(" ")) {
      if (!id || asked.has(id)) continue;
      asked.add(id);
      getSound(id).then(({ voice }) => useVoices.setState({ [id]: voice }), () => asked.delete(id));
    }
  }, [wanted]);
  return useVoices();
}
