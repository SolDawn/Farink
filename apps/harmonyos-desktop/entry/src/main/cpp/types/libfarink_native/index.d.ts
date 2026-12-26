export class TerminalService {
  constructor(filesDir: string);
  request(request: string): Promise<string>;
  setLocalRoots(roots: string): void;
  setCredential(id: string, secret: string | null): void;
}
