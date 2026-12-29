/** Bridge so the stack header can clear Story-screen removal prevention before a replace. */
type ReleaserEntry = { token: symbol; releaser: () => void };
let activeEntry: ReleaserEntry | null = null;

export function setPlayerBackPreventionReleaser(releaser: (() => void) | null): () => void {
  if (releaser === null) {
    activeEntry = null;
    return () => {};
  }
  const token = Symbol('player-back-prevention');
  activeEntry = { token, releaser };
  return () => {
    if (activeEntry?.token === token) activeEntry = null;
  };
}

export function releasePlayerBackPrevention(): void {
  activeEntry?.releaser();
}
