// Shared ban semantics: mirrors the admin plugin, where an expired ban is
// lazily lifted at session create and no longer counts as banned.
export function isBanned(user: {
  banned?: boolean | number | null;
  banExpires?: Date | string | null;
}): boolean {
  if (!user.banned) return false;
  return !user.banExpires || new Date(user.banExpires).getTime() > Date.now();
}
