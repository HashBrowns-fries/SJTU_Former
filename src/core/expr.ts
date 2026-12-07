/**
 * Pure, safe recursive-descent evaluator for InfoPlus dynamic view expressions
 * (e.g. `$fieldSFCGJCF=='2'`, `$fieldGLisEmpty.indexOf("false")>=0`, `count($fieldCountry)`).
 * Never uses `eval` or `Function`.
 */

type Token =
  | { type: "str"; value: string }
  | { type: "num"; value: number }
  | { type: "bool"; value: boolean }
  | { type: "var"; name: string }
  | { type: "ident"; name: string }
  | { type: "op"; value: string }
  | { type: "punct"; value: string };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // String literal '...' or "..."
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let out = "";
      while (i < len && expr[i] !== quote) {
        if (expr[i] === "\\" && i + 1 < len) {
          i++;
        }
        out += expr[i];
        i++;
      }
      if (i < len && expr[i] === quote) i++;
      tokens.push({ type: "str", value: out });
      continue;
    }

    // Multi-char operators
    const two = expr.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "&&" || two === "||") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }

    if ("<>!+-*/".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }

    if ("().,[]".includes(ch)) {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch)) {
      let numStr = "";
      while (i < len && /[0-9.]/.test(expr[i]!)) {
        numStr += expr[i];
        i++;
      }
      tokens.push({ type: "num", value: Number(numStr) });
      continue;
    }

    // Variable `$fieldName`
    if (ch === "$") {
      i++;
      let name = "";
      while (i < len && /[A-Za-z0-9_]/.test(expr[i]!)) {
        name += expr[i];
        i++;
      }
      tokens.push({ type: "var", name });
      continue;
    }

    // Identifier / boolean / null
    if (/[A-Za-z_]/.test(ch)) {
      let ident = "";
      while (i < len && /[A-Za-z0-9_]/.test(expr[i]!)) {
        ident += expr[i];
        i++;
      }
      if (ident === "true") tokens.push({ type: "bool", value: true });
      else if (ident === "false") tokens.push({ type: "bool", value: false });
      else tokens.push({ type: "ident", name: ident });
      continue;
    }

    // Unknown token: fail safely
    throw new Error(`Unsupported token '${ch}' in expression: ${expr}`);
  }

  return tokens;
}

function unwrapFieldVal(val: unknown): unknown {
  if (val === null || val === undefined) return "";
  if (Array.isArray(val)) {
    // InfoPlus scalar/repeat expressions often compare against first element or joined string
    if (val.length === 0) return "";
    if (val.length === 1) return unwrapFieldVal(val[0]);
    return val.map((v) => String(unwrapFieldVal(v))).join(",");
  }
  return val;
}

function countNonEmpty(val: unknown): number {
  if (val === null || val === undefined || val === "") return 0;
  if (Array.isArray(val)) return val.length;
  return 1;
}

function looseEquals(a: unknown, b: unknown): boolean {
  const ua = unwrapFieldVal(a);
  const ub = unwrapFieldVal(b);
  if (ua === ub) return true;
  if ((ua === "" || ua === null || ua === undefined) && (ub === "" || ub === null || ub === undefined)) {
    return true;
  }
  return String(ua) === String(ub);
}

function toNum(v: unknown): number {
  const u = unwrapFieldVal(v);
  if (typeof u === "number") return u;
  if (typeof u === "boolean") return u ? 1 : 0;
  if (typeof u === "string") {
    const trimmed = u.trim();
    if (!trimmed) return 0;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function toBool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  const u = unwrapFieldVal(v);
  if (typeof u === "boolean") return u;
  if (typeof u === "number") return u !== 0 && !Number.isNaN(u);
  if (typeof u === "string") {
    const s = u.trim().toLowerCase();
    return s !== "" && s !== "false" && s !== "0";
  }
  return Boolean(u);
}

class Parser {
  private pos = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly data: Readonly<Record<string, unknown>>,
    private readonly rowIndex = 0,
  ) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token | undefined {
    return this.tokens[this.pos++];
  }

  private matchPunct(p: string): boolean {
    const t = this.peek();
    if (t?.type === "punct" && t.value === p) {
      this.pos++;
      return true;
    }
    return false;
  }

  private matchOp(op: string): boolean {
    const t = this.peek();
    if (t?.type === "op" && t.value === op) {
      this.pos++;
      return true;
    }
    return false;
  }

  parseOr(): unknown {
    let left = this.parseAnd();
    while (this.matchOp("||")) {
      const right = this.parseAnd();
      left = toBool(left) || toBool(right);
    }
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseEquality();
    while (this.matchOp("&&")) {
      const right = this.parseEquality();
      left = toBool(left) && toBool(right);
    }
    return left;
  }

  private parseEquality(): unknown {
    let left = this.parseComparison();
    while (true) {
      if (this.matchOp("==")) {
        const right = this.parseComparison();
        left = looseEquals(left, right);
      } else if (this.matchOp("!=")) {
        const right = this.parseComparison();
        left = !looseEquals(left, right);
      } else {
        break;
      }
    }
    return left;
  }

  private parseComparison(): unknown {
    let left = this.parseAdditive();
    while (true) {
      if (this.matchOp("<")) {
        const right = this.parseAdditive();
        left = toNum(left) < toNum(right);
      } else if (this.matchOp("<=")) {
        const right = this.parseAdditive();
        left = toNum(left) <= toNum(right);
      } else if (this.matchOp(">")) {
        const right = this.parseAdditive();
        left = toNum(left) > toNum(right);
      } else if (this.matchOp(">=")) {
        const right = this.parseAdditive();
        left = toNum(left) >= toNum(right);
      } else {
        break;
      }
    }
    return left;
  }

  private parseAdditive(): unknown {
    let left = this.parseUnary();
    while (true) {
      if (this.matchOp("+")) {
        const right = this.parseUnary();
        if (typeof left === "string" || typeof right === "string") {
          left = String(unwrapFieldVal(left)) + String(unwrapFieldVal(right));
        } else {
          left = toNum(left) + toNum(right);
        }
      } else if (this.matchOp("-")) {
        const right = this.parseUnary();
        left = toNum(left) - toNum(right);
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): unknown {
    if (this.matchOp("!")) {
      return !toBool(this.parseUnary());
    }
    if (this.matchOp("-")) {
      return -toNum(this.parseUnary());
    }
    return this.parsePostfix();
  }

  private parsePostfix(): unknown {
    let val = this.parsePrimary();
    while (this.matchPunct(".")) {
      const member = this.next();
      if (member?.type !== "ident") {
        throw new Error("Expected identifier after '.'");
      }
      if (this.matchPunct("(")) {
        const args: unknown[] = [];
        if (!this.matchPunct(")")) {
          do {
            args.push(this.parseOr());
          } while (this.matchPunct(","));
          if (!this.matchPunct(")")) {
            throw new Error("Expected ')' after method arguments");
          }
        }
        const s = String(unwrapFieldVal(val));
        if (member.name === "indexOf") {
          val = s.indexOf(String(args[0] ?? ""));
        } else if (member.name === "includes" || member.name === "contains") {
          val = s.includes(String(args[0] ?? ""));
        } else if (member.name === "trim") {
          val = s.trim();
        } else {
          throw new Error(`Unsupported method '${member.name}'`);
        }
      } else if (member.name === "length") {
        val = Array.isArray(val) ? val.length : String(unwrapFieldVal(val)).length;
      } else {
        throw new Error(`Unsupported property '${member.name}'`);
      }
    }
    return val;
  }

  private parsePrimary(): unknown {
    const t = this.next();
    if (!t) throw new Error("Unexpected end of expression");

    if (t.type === "str" || t.type === "num" || t.type === "bool") {
      return t.value;
    }

    if (t.type === "var") {
      if (t.name === "INDEX") return this.rowIndex;
      const raw = t.name in this.data ? this.data[t.name] : "";
      if (Array.isArray(raw) && raw.length > 0) {
        return raw;
      }
      return raw ?? "";
    }

    if (t.type === "ident") {
      if (t.name === "null" || t.name === "undefined") return "";
      if (this.matchPunct("(")) {
        const args: unknown[] = [];
        if (!this.matchPunct(")")) {
          do {
            args.push(this.parseOr());
          } while (this.matchPunct(","));
          if (!this.matchPunct(")")) {
            throw new Error("Expected ')' after function arguments");
          }
        }
        if (t.name === "count") {
          return countNonEmpty(args[0]);
        }
        throw new Error(`Unsupported function '${t.name}'`);
      }
      return t.name;
    }

    if (t.type === "punct" && t.value === "(") {
      const inner = this.parseOr();
      if (!this.matchPunct(")")) {
        throw new Error("Expected closing ')'");
      }
      return inner;
    }

    throw new Error(`Unexpected token in expression: ${JSON.stringify(t)}`);
  }
}

/**
 * Evaluates an InfoPlus boolean condition expression against form `data`.
 * Returns `null` if the expression cannot be safely evaluated (caller should treat as indeterminate/true).
 */
export function evaluateInfoPlusCondition(
  expr: string,
  data: Readonly<Record<string, unknown>>,
  rowIndex = 0,
): boolean | null {
  const trimmed = expr.trim();
  if (!trimmed) return null;
  try {
    const tokens = tokenize(trimmed);
    if (tokens.length === 0) return null;
    const parser = new Parser(tokens, data, rowIndex);
    const val = parser.parseOr();
    return toBool(val);
  } catch {
    return null;
  }
}
