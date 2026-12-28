// Match the locked action passed by Brain Kit's composer.tsx, including the
// detail that is still supplied when the action has an unavailable reason.
export const handoff = {
  label: 'Continue on another backend',
  detail: 'starts a new linked chat; this one stays',
  why: 'no other backend set up',
  onSelect: () => { throw new Error('Unavailable handoff was activated') },
}
