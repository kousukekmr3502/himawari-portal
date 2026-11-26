const enc = new TextEncoder();
const hex = (buffer) =>
  [...new Uint8Array(buffer)]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
export const randomToken = () =>
  hex(crypto.getRandomValues(new Uint8Array(32)));
export const sha256 = async (value) =>
  hex(await crypto.subtle.digest("SHA-256", enc.encode(value)));
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length)
    return false;
  let n = 0;
  for (let i = 0; i < a.length; i++) n |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return n === 0;
}
export async function passwordHash(password, salt = randomToken()) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bytes = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: enc.encode(salt),
      iterations: 100000,
      hash: "SHA-256",
    },
    key,
    256,
  );
  return `pbkdf2-sha256$100000$${salt}$${hex(bytes)}`;
}
export async function verifyPassword(password, stored) {
  const p = stored.split("$");
  return (
    p.length === 4 && safeEqual(await passwordHash(password, p[2]), stored)
  );
}
export function validPassword(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 4096;
}
export const publicUser = (u) => ({
  id: u.id,
  loginId: u.login_id,
  name: u.name,
  role: u.role,
  active: !!u.active,
  mustChange: !!u.must_change,
});
