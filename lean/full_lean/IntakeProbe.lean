/- Diagnostic process in the candidate container. The independent audit supplies the
   canonical statement hash. No output of this program is kernel evidence. -/
import Lean
import Candidate

namespace PnpProbe
open Lean Meta Elab Command Term Tactic

partial def flattenAnd (e : Expr) : List Expr :=
  match e.and? with
  | some (a, b) => flattenAnd a ++ flattenAnd b
  | none => [e]

def moduleName (env : Environment) (c : Name) : Option Name :=
  match env.getModuleIdxFor? c with
  | some idx => some env.header.moduleNames[idx.toNat]!
  | none => none

def owned (pfx c : Name) : Bool :=
  pfx.isPrefixOf (privateToUserName c)

-- Monolithic assembly puts credited dependencies in Candidate. Modular
-- assembly gives them Dep_<index> modules. Neither is an upstream target.
def assembledModule (r : Name) : Bool :=
  r == `Candidate || (r.toString.startsWith "Dep_" && (r.toString.drop 4).toString.toNat?.isSome)

def closure (env : Environment) (start : Array Name) : Option NameSet := Id.run do
  let mut seen : NameSet := {}
  let mut todo := start.toList
  let mut fuel := 400000
  while fuel > 0 do
    fuel := fuel - 1
    match todo with
    | [] => break
    | c :: rest =>
      todo := rest
      if seen.contains c then continue
      seen := seen.insert c
      if (moduleName env c).any assembledModule then
        if let some ci := env.find? c then
          let mut cs := ci.type.getUsedConstants
          match ci with
          | .defnInfo d => cs := cs ++ d.value.getUsedConstants
          | .opaqueInfo d => cs := cs ++ d.value.getUsedConstants
          | .inductInfo v => cs := cs ++ v.ctors.toArray
          | _ => pure ()
          todo := cs.toList ++ todo
  return if todo.isEmpty then some seen else none

def libRoots : List Name := [`Init, `Lean, `Std, `Mathlib, `Batteries, `Aesop, `Qq, `Plausible, `ProofWidgets, `ImportGraph, `LeanSearchClient, `Cli]

-- Reject a tactic result that uses the submitted theorem, including through
-- auxiliary declarations. An incomplete dependency walk cannot count as a hit.
def independent (env : Environment) (root : Name) (proof : Expr) : Bool := Id.run do
  let mut todo := proof.getUsedConstants.toList
  let mut seen : NameSet := {}
  for _ in [:400000] do
    let c :: rest := todo | return true
    todo := rest
    if c == root then return false
    if seen.contains c || !owned root.getRoot c then continue
    seen := seen.insert c
    let some ci := env.find? c | return false
    if ci.isTheorem then return false
    todo := ci.type.getUsedConstants.toList ++ todo
    if let some v := ci.value? then
      todo := v.getUsedConstants.toList ++ todo
  return false

def tryTac (root : Name) (goalType : Expr) (tac : Syntax) (hb : Nat) : TermElabM Bool := do
  let s ← saveState
  let init ← IO.getNumHeartbeats
  let act : TermElabM Bool :=
    withTheReader Core.Context (fun c => { c with maxHeartbeats := hb * 1000, initHeartbeats := init }) do
      let mvar ← mkFreshExprMVar goalType
      let rem ← Tactic.run mvar.mvarId! (Tactic.withoutRecover (evalTactic tac))
      let e ← instantiateMVars mvar
      return rem.isEmpty && !e.hasSorry && !e.hasExprMVar && independent (← getEnv) root e
  let r ← tryCatchRuntimeEx (Term.withoutErrToSorry act) (fun _ => pure false)
  s.restore
  return r

elab "#pnp_probe" : command => liftTermElabM do
  let some root ← IO.getEnv "PNP_ROOT" | throwError "missing root"
  let some statementHash ← IO.getEnv "PNP_STATEMENT_HASH" | throwError "missing statement hash"
  let name := root.toName
  let env ← getEnv
  let info ← getConstInfo name
  let some cl := closure env info.type.getUsedConstants | throwError "closure budget"
  let mut roots : Std.HashMap String Nat := {}
  let mut nonLib : Array String := #[]
  for c in cl do
    if let some mod := moduleName env c then
      if assembledModule mod then continue
      let r := mod.getRoot
      roots := roots.insert r.toString (roots.getD r.toString 0 + 1)
      if !libRoots.contains r then nonLib := nonLib.push c.toString
  let names := nonLib.qsort (· < ·)
  let target := Json.mkObj [("roots", Json.mkObj (roots.toList.map fun (k,n) => (k,toJson n))),
    ("declarations", toJson (names.extract 0 200)), ("truncated", toJson (decide (names.size > 200)))]
  -- Command elaboration captures IO.getStdout until the command finishes.
  let stdout ← IO.FS.Handle.mk "/dev/stdout" .write
  stdout.putStrLn (Json.mkObj [("statement_hash", toJson statementHash), ("target",target)]).compress
  stdout.flush
  if (← IO.getEnv "PNP_TRIVIAL") == some "off" then return
  -- triviality probe
  forallTelescope info.type fun xs body => do
    let cs := flattenAnd body
    let mut fell : Nat := 0
    let mut byTactic : Std.HashMap String Nat := {}
    for c in cs do
      let goal ← mkForallFVars xs c
      let goal ← instantiateMVars goal
      let mut ids : Array Ident := #[]
      for k in c.getUsedConstants do
        if ids.size < 30 && !k.isInternal && !isPrivateName k then
          if let some (.defnInfo _) := env.find? k then
            let lib := match moduleName env k with
              | some mod => libRoots.contains mod.getRoot
              | none => false
            if !lib then ids := ids.push (mkIdent (`_root_ ++ k))
      let args ← ids.mapM fun i => `(Lean.Parser.Tactic.simpLemma| $i:ident)
      let tacs : Array (String × Syntax) := #[
        ("rfl", ← `(tactic| (intros; rfl))),
        ("simp_all", ← `(tactic| (intros; simp_all))),
        ("simp_all+defs", ← `(tactic| (intros; simp_all [$args,*]))),
        ("decide", ← `(tactic| (intros; decide))),
        ("omega", ← `(tactic| (intros; omega))),
        ("defs+split", ← `(tactic| (intros; simp_all [$args,*] <;> split <;> simp_all [$args,*]))),
        ("grind", ← `(tactic| (intros; grind)))]
      let mut hit : Option String := none
      for (label, tac) in tacs do
        if hit.isNone then
          if ← tryTac name goal tac 400000 then hit := some label
      if let some label := hit then
        fell := fell + 1
        byTactic := byTactic.insert label (byTactic.getD label 0 + 1)
    let parts := Json.mkObj [("total", toJson cs.length), ("fallen", toJson fell),
      ("by_tactic", Json.mkObj (byTactic.toList.map fun (k,n) => (k,toJson n)))]
    stdout.putStrLn (Json.mkObj [("parts",parts)]).compress
    stdout.flush

end PnpProbe

#pnp_probe
