import { useQuery } from "@tanstack/react-query";
import { rpc } from "@/lib/db";

/** Minutes a trial bought now gets: longer while our own engine is the default (trial_minutes() in the database). */
export function useTrialMinutes(): number {
  const { data } = useQuery({
    queryKey: ["trial_minutes"],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await rpc<number>("trial_minutes");
      if (error || !data) throw new Error(error?.message ?? "no trial length");
      return data;
    },
  });
  return data ?? 4;
}
