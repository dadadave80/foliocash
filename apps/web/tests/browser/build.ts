// This in-memory entrypoint is only consumed by Playwright's intercepted pages.
// Production routes never select a test wallet, synthetic balances or mock RPC.
export async function walletBundle(kind: "fixture" | "validator") {
  const result = await Bun.build({
    entrypoints: [
      import.meta.dir +
        (kind === "fixture" ? "/harness.tsx" : "/validator.tsx"),
    ],
    target: "browser",
    format: "esm",
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [
      {
        name: "test-shell",
        setup(build) {
          if (kind === "validator") {
            build.onResolve({ filter: /^@foliocash\/sdk$/ }, (args) => {
              if (args.importer.endsWith("/apps/web/lib/owner/chain.ts"))
                return { path: import.meta.dir + "/validator-rpc.ts" };
            });
          }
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
  return result.outputs[0].text();
}
if (import.meta.main)
  await Bun.write(Bun.stdout, await walletBundle("fixture"));
