// Headers and examples are bundled as text (import ... with { type: "text" }).
declare module "*.h" {
    const text: string;
    export default text;
}
declare module "*.c" {
    const text: string;
    export default text;
}
