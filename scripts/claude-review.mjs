#!/usr/bin/env node
// The Claude-first reviewer, kept for hooks.review commands written before review.mjs: Claude reviews, and Codex
// only when a fallback model is named (--fallback-model, or WORKBENCH_FALLBACK_MODEL and WORKBENCH_FALLBACK_EFFORT)
// and Claude is unavailable. It takes every review.mjs flag; new reviewers use review.mjs, which runs Codex first.
import { main } from "./review.mjs";

main(process.argv.slice(2), { legacy: true });
