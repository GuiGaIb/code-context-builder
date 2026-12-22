declare module 'picomatch' {
  interface PicomatchOptions {
    dot?: boolean;
    windows?: boolean;
  }

  type Picomatch = (
    glob: string,
    options?: PicomatchOptions,
  ) => (input: string) => boolean;

  const picomatch: Picomatch;
  export default picomatch;
}
