export function rolloutRequired(current, desired) {
  return current.image !== desired.image;
}
