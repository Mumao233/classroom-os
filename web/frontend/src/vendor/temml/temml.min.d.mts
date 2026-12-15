declare const temml: {
  renderToString(expression: string, options: {
    xml: true; displayMode: boolean; throwOnError: true; trust: false; maxExpand: number;
    maxSize: [number, number]; wrap: 'none'; macros: Record<string, string>;
  }): string;
};
export default temml;
