# solvchem

This repository contains the chemistry crate (`solvmate-chem`) and 2D molecule editor (`solvmate-sketcher` and `solvmate-web`) refactored out of [solvmate](https://github.com/jmwoll/solvmate), described in:

> **Solvmate 3.0–Physics-informed pairwise graph networks for temperature-dependent solvent recommendation in the browser**  
> Jan Wollschläger · *ChemRxiv* (20 December 2026) · [DOI](https://doi.org/10.26434/chemrxiv.15014508/v1)

It extracts the standalone cheminformatics core and browser-ready 2D structure editor so they can be reused independently of Solvmate's solubility prediction models.

## Design

Following the architectural rationale described in the Solvmate 3.0 preprint:

- **Rethinking software supply-chain risks:** The current cybersecurity situation requires rethinking traditional scientific and web software stacks that pull in deep, opaque trees of third-party packages, native bindings, and remote CDN scripts. Minimizing the dependency surface is essential for auditability, reproducibility, and secure deployment in offline or air-gapped environments.
- **Self-contained, zero-dependency Rust cheminformatics:** Common cheminformatics functionality—OpenSMILES parsing and canonicalization, Kekulization, aromaticity and stereochemistry perception, graph featurization, circular fingerprints, MDL Molfile V2000 I/O, solvent parsing, and interactive 2D molecule editing—is implemented from scratch in pure Rust with zero external Cargo crates and zero npm/CDN dependencies.
