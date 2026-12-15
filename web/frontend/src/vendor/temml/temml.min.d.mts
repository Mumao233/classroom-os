declare const temml: {
  render(expression: string, root: HTMLElement, options: {
    displayMode: boolean; throwOnError: true; trust: false; maxExpand: number;
    maxSize: [number, number]; wrap: 'none'; macros: Record<string, string>;
  }): void;
};
export default temml;
