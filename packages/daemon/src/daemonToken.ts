import { newToken } from "./config.js";

/**
 * This machine's token, as the listeners read it now (#319).
 *
 * One object for every listener of the daemon, so a rotation reaches the
 * tailnet listener and the loopback listener at the same moment. A listener
 * reads `current` at each request and never keeps a copy.
 *
 * A rotation closes every socket that got in with the old token. The reason
 * to rotate is that somebody else may hold the token, and a socket they
 * opened before the rotation must not stay open after it. A socket that got
 * in over loopback or the tailnet stays open, because no token let it in.
 */
export class DaemonToken {
  private closers = new Set<() => void>();

  constructor(private value: string, private persist: (token: string) => void) {}

  get current(): string {
    return this.value;
  }

  /** Record a socket that got in with the token. The answer forgets it, for a socket that closes first. */
  onRotate(close: () => void): () => void {
    this.closers.add(close);
    return () => { this.closers.delete(close); };
  }

  /**
   * Make a new token, write it, and close the sockets the old one let in.
   * The file is written first: a daemon that stops between the two starts
   * again with the new token, and never with one nobody has.
   */
  rotate(): string {
    const next = newToken();
    this.persist(next);
    this.value = next;
    const closers = [...this.closers];
    this.closers.clear();
    for (const close of closers) close();
    return next;
  }
}
