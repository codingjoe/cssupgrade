import * as csstree from "css-tree"

const {
  AtKeyword,
  Comment,
  LeftCurlyBracket,
  RightCurlyBracket,
  Semicolon,
  WhiteSpace,
} = csstree.tokenTypes

/**
 * Character code of the nesting selector.
 */
const ampersandCode = 0x26

/**
 * @typedef {Object} SourceRange
 * @property {number} start - Offset of the first character.
 * @property {number} end - Offset after the last character.
 */

/**
 * @typedef {Object} ParsedCss
 * @property {import("css-tree").CssNode} ast - Parsed CSS syntax tree.
 * @property {SourceRange[]} comments - Comment ranges in source order.
 */

/**
 * Check whether two selector nodes serialize identically.
 *
 * @param {import("css-tree").CssNode} left - First selector node.
 * @param {import("css-tree").CssNode} right - Second selector node.
 * @returns {boolean} True when both nodes are equal.
 */
export function isEqualSelectorNode(left, right) {
  return csstree.generate(left) === csstree.generate(right)
}

/**
 * Consume the current token range as a raw block item.
 *
 * @this {Object} Active css-tree parser.
 * @returns {import("css-tree").CssNode} Raw node.
 */
function consumeRawBlockItem() {
  return this.Raw(null, true)
}

/**
 * Consume the current token range as a raw declaration.
 *
 * @this {Object} Active css-tree parser.
 * @returns {import("css-tree").CssNode} Raw node.
 */
function consumeRawDeclaration() {
  return this.Raw(this.consumeUntilSemicolonIncluded, true)
}

/**
 * Consume a declaration, a nested style rule, or a raw declaration.
 *
 * @this {Object} Active css-tree parser.
 * @returns {import("css-tree").CssNode} Declaration, nested rule, or Raw node.
 */
function consumeStyleBlockItem() {
  if (this.isDelim(ampersandCode)) {
    return this.parseWithFallback(this.Rule, consumeRawBlockItem)
  }

  if (this.tokenType === Semicolon) {
    return consumeRawDeclaration.call(this)
  }

  const startToken = this.tokenIndex
  let blockItem

  try {
    blockItem = this.Declaration()
  } catch {
    this.skip(startToken - this.tokenIndex)
    blockItem = this.parseWithFallback(this.Rule, consumeRawDeclaration)
  }

  const endToken = this.tokenIndex

  if (
    blockItem.type === "Declaration" &&
    !blockItem.property.startsWith("--") &&
    blockItem.value.type === "Raw" &&
    blockItem.value.value.includes("{")
  ) {
    this.skip(startToken - this.tokenIndex)
    const rule = this.parseWithFallback(this.Rule, consumeRawDeclaration)

    if (rule.prelude?.type === "SelectorList") {
      blockItem = rule
    } else {
      this.skip(endToken - this.tokenIndex)
    }
  }

  if (this.tokenType === Semicolon) {
    this.next()
  }

  return blockItem
}

/**
 * Parse a block, including nested style rules inside style blocks.
 *
 * @this {Object} Active css-tree parser.
 * @param {boolean} isStyleBlock - Whether the block holds declarations.
 * @returns {import("css-tree").CssNode} Block node.
 */
function parseBlockWithNestedRules(isStyleBlock) {
  const start = this.tokenStart
  const children = this.createList()

  this.eat(LeftCurlyBracket)

  scan: while (!this.eof) {
    switch (this.tokenType) {
      case RightCurlyBracket:
        break scan
      case WhiteSpace:
      case Comment:
        this.next()
        break
      case AtKeyword:
        children.push(
          this.parseWithFallback(
            this.Atrule.bind(this, isStyleBlock),
            consumeRawBlockItem,
          ),
        )
        break
      default:
        if (isStyleBlock) {
          children.push(consumeStyleBlockItem.call(this))
        } else {
          children.push(this.parseWithFallback(this.Rule, consumeRawBlockItem))
        }
    }
  }

  if (!this.eof) {
    this.eat(RightCurlyBracket)
  }

  return {
    type: "Block",
    loc: this.getLocation(start, this.tokenStart),
    children,
  }
}

const nestedRuleSyntax = csstree.fork({
  node: {
    Block: { parse: parseBlockWithNestedRules },
  },
})

/**
 * Record the range of every comment in the source text.
 *
 * @param {SourceRange[]} comments - Collected comment ranges.
 * @param {string} _value - Comment text without delimiters.
 * @param {{start: {offset: number}, end: {offset: number}}} loc - Comment location.
 * @returns {void}
 */
function recordComment(comments, _value, loc) {
  comments.push({ start: loc.start.offset, end: loc.end.offset })
}

/**
 * Parse CSS and collect its comments, which the syntax tree does not include.
 *
 * @param {string} css - CSS source text.
 * @returns {ParsedCss} Syntax tree and comment ranges.
 */
export function parseCss(css) {
  const comments = []

  return {
    ast: nestedRuleSyntax.parse(css, {
      positions: true,
      onComment: recordComment.bind(null, comments),
    }),
    comments,
  }
}
