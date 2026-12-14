// Only recognise session ownership errors. Other failures keep their original detail.
export function threadLocked(error) {
  return error?.threadLocked === true ||
    /already has an active writer|(?:thread|session) (?:is )?(?:already )?(?:locked|in use|open in another window)\b|Ce fil Codex est en cours d’utilisation ailleurs|Cette session est déjà ouverte dans une autre fenêtre|Le fil est ouvert dans une autre fenêtre/i.test(error?.message ?? String(error));
}
