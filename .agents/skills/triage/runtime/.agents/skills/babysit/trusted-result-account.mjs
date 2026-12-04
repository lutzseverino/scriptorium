// The repository supplies a REST login. Keep its spelling for diagnostics.
export function configuredResultLogin(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Compare GitHub's ASCII login spelling, including an App's [bot] suffix.
const foldLogin = (login) =>
  login.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export function matchesResultAccount(login, trustedLogin) {
  return (
    typeof login === "string" &&
    typeof trustedLogin === "string" &&
    trustedLogin.length > 0 &&
    foldLogin(login) === foldLogin(trustedLogin)
  );
}
