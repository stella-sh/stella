// Pictures a scene imports as `demo-asset:<file>`: build.ts inlines them as data URLs.
declare module "demo-asset:*" {
  const url: string;
  export default url;
}
