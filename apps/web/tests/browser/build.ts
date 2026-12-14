// This in-memory entrypoint is only consumed by Playwright's intercepted pages.
// Production routes never select a test wallet, synthetic balances or mock RPC.
const result = await Bun.build({
  entrypoints: [import.meta.dir + "/harness.tsx"],
  target: "browser",
  format: "esm",
  minify: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  plugins: [
    {
      name: "test-shell",
      setup(build) {
        build.onResolve(
          { filter: /^next\/(navigation|link|dynamic)$|\/PrivySession$/ },
          (args) => ({ path: args.path, namespace: "router" }),
        );
        build.onLoad({ filter: /.*/, namespace: "router" }, ({ path }) => {
          const contents =
            path === "next/navigation"
              ? "export const usePathname=()=>location.pathname;export const useRouter=()=>({push:p=>location.assign(p),replace:p=>location.replace(p)})"
              : path === "next/link"
                ? "export default function Link(props){return <a {...props}/>}"
                : "export default ()=>()=>null";
          return { contents, loader: "tsx" };
        });
      },
    },
  ],
});
if (!result.success || result.outputs.length !== 1)
  throw new AggregateError(result.logs, "Browser journey bundle failed.");
await Bun.write(Bun.stdout, result.outputs[0]);
