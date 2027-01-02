export const remoteOrigin = (value: string) => {
  if (!value || value.length > 512 || !value.startsWith("https://")) return
  const authority = value.slice("https://".length)
  if (!authority || authority.includes("/") || authority.includes("@") ||
      authority.includes("?") || authority.includes("#")) return
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        url.pathname !== "/") return
    // URL omits the default HTTPS port; accept an explicitly written :443.
    if (value !== url.origin && !(url.port === "" && value === `${url.origin}:443`)) return
    return url.origin
  } catch {}
}

// The remote service owns the spelling of its paths. Never resolve them on this host.
export const projectDirectory = (path: string, service?: string) =>
  service && remoteOrigin(service)
    ? /^\/(?![\\/])|^[A-Za-z]:[\\/]/.test(path)
    : path.startsWith("/")
