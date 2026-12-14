import Lake
open Lake DSL

package «foliocash» where
  leanOptions := #[⟨`warningAsError, true⟩]

require aeneas from "../.tools/extraction/backends/lean"

@[default_target]
lean_lib FolioCash where
  globs := #[.submodules `FolioCash]
