/**
 * Gradient-boosted regression trees (least-squares boosting, XGBoost-style),
 * written in plain TypeScript so it can train inside a Next.js API route.
 *
 * Each round fits a shallow regression tree to the current residuals and adds
 * it to the ensemble, scaled by the learning rate. Row subsampling adds
 * randomness (stochastic gradient boosting) and reduces overfitting.
 */

type TreeNode =
  | { leaf: true; value: number }
  | { leaf: false; feature: number; threshold: number; left: TreeNode; right: TreeNode };

export interface GBMOptions {
  nEstimators?: number;
  learningRate?: number;
  maxDepth?: number;
  minSamplesLeaf?: number;
  subsample?: number; // fraction of rows used per tree
  seed?: number;
}

/** Small deterministic PRNG so the same data always gives the same model. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class GradientBoostingRegressor {
  readonly nEstimators: number;
  readonly learningRate: number;
  readonly maxDepth: number;
  readonly minSamplesLeaf: number;
  readonly subsample: number;
  private readonly seed: number;

  private base = 0;
  private trees: TreeNode[] = [];
  private gains: number[] = [];

  constructor(opts: GBMOptions = {}) {
    this.nEstimators = opts.nEstimators ?? 200;
    this.learningRate = opts.learningRate ?? 0.05;
    this.maxDepth = opts.maxDepth ?? 3;
    this.minSamplesLeaf = opts.minSamplesLeaf ?? 8;
    this.subsample = opts.subsample ?? 0.8;
    this.seed = opts.seed ?? 42;
  }

  fit(X: number[][], y: number[]): this {
    const n = X.length;
    if (n === 0) throw new Error("No training rows");
    const nFeatures = X[0].length;
    const rand = mulberry32(this.seed);

    this.base = y.reduce((s, v) => s + v, 0) / n;
    this.trees = [];
    this.gains = new Array(nFeatures).fill(0);

    const pred = new Array(n).fill(this.base);
    const residual = new Array(n).fill(0);

    for (let m = 0; m < this.nEstimators; m++) {
      for (let i = 0; i < n; i++) residual[i] = y[i] - pred[i];

      const rows: number[] = [];
      for (let i = 0; i < n; i++) if (rand() < this.subsample) rows.push(i);
      if (rows.length < 2 * this.minSamplesLeaf) continue;

      const tree = this.buildTree(X, residual, rows, 0, nFeatures);
      this.trees.push(tree);
      for (let i = 0; i < n; i++) pred[i] += this.learningRate * evalTree(tree, X[i]);
    }
    return this;
  }

  predictOne(x: number[]): number {
    let p = this.base;
    for (const t of this.trees) p += this.learningRate * evalTree(t, x);
    return p;
  }

  predict(X: number[][]): number[] {
    return X.map((x) => this.predictOne(x));
  }

  /** Share of total squared-error reduction contributed by each feature (sums to 1). */
  featureImportance(): number[] {
    const total = this.gains.reduce((s, g) => s + g, 0);
    return this.gains.map((g) => (total > 0 ? g / total : 0));
  }

  private buildTree(
    X: number[][],
    r: number[],
    rows: number[],
    depth: number,
    nFeatures: number
  ): TreeNode {
    const n = rows.length;
    let sum = 0;
    for (const i of rows) sum += r[i];
    const mean = sum / n;

    if (depth >= this.maxDepth || n < 2 * this.minSamplesLeaf) return { leaf: true, value: mean };

    // Find the split that maximises reduction in squared error:
    //   gain = sumL²/nL + sumR²/nR − sum²/n
    const parentScore = (sum * sum) / n;
    let bestGain = 1e-12;
    let bestFeature = -1;
    let bestThreshold = 0;

    const sorted = rows.slice();
    for (let f = 0; f < nFeatures; f++) {
      sorted.sort((a, b) => X[a][f] - X[b][f]);
      let sumL = 0;
      for (let k = 0; k < n - 1; k++) {
        sumL += r[sorted[k]];
        const nL = k + 1;
        const nR = n - nL;
        if (nL < this.minSamplesLeaf || nR < this.minSamplesLeaf) continue;
        const xa = X[sorted[k]][f];
        const xb = X[sorted[k + 1]][f];
        if (xa === xb) continue; // can't split between equal values
        const sumR = sum - sumL;
        const gain = (sumL * sumL) / nL + (sumR * sumR) / nR - parentScore;
        if (gain > bestGain) {
          bestGain = gain;
          bestFeature = f;
          bestThreshold = (xa + xb) / 2;
        }
      }
    }

    if (bestFeature < 0) return { leaf: true, value: mean };

    this.gains[bestFeature] += bestGain;
    const left: number[] = [];
    const right: number[] = [];
    for (const i of rows) (X[i][bestFeature] <= bestThreshold ? left : right).push(i);

    return {
      leaf: false,
      feature: bestFeature,
      threshold: bestThreshold,
      left: this.buildTree(X, r, left, depth + 1, nFeatures),
      right: this.buildTree(X, r, right, depth + 1, nFeatures),
    };
  }
}

function evalTree(node: TreeNode, x: number[]): number {
  while (!node.leaf) node = x[node.feature] <= node.threshold ? node.left : node.right;
  return node.value;
}
