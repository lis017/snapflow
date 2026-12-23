export function diagnose({ candidate, observations }) {
  return { cause: candidate, nextCheck: null };
}
