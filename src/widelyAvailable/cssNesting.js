import { generate } from "css-tree"
import { styleRuleAtRules } from "../atRules.js"
import { isEqualSelectorNode, parseCss } from "../parser.js"
import {
  calculateNodesSpecificity,
  calculateSpecificity,
  isEqualSpecificity,
} from "../specificity.js"

/** @typedef {import("../index.js").TransformResult} TransformResult */

/** @typedef {import("../parser.js").SourceRange} SourceRange */

/**
 * CSS whitespace characters.
 */
const cssWhitespaceCharacters = new Set([" ", "\t", "\n", "\r", "\f"])

/**
 * Check whether a rule only holds declarations.
 *
 * @param {import("css-tree").CssNode} rule - Syntax tree node.
 * @returns {boolean} True when the node is a style rule with declarations only.
 */
function isPlainRule(rule) {
  return (
    rule.type === "Rule" &&
    rule.prelude.type === "SelectorList" &&
    [...rule.block.children].every((child) => child.type === "Declaration")
  )
}

/**
 * Check whether selector nodes contain a pseudo-element.
 *
 * @param {Iterable<import("css-tree").CssNode>} nodes - Selector nodes.
 * @returns {boolean} True when a node is a pseudo-element.
 */
function hasPseudoElementNodes(nodes) {
  return [...nodes].some((node) => node.type === "PseudoElementSelector")
}

/**
 * Check whether a rule selects a pseudo-element.
 *
 * @param {import("css-tree").CssNode} rule - Style rule.
 * @returns {boolean} True when a selector contains a pseudo-element.
 */
function hasPseudoElement(rule) {
  return [...rule.prelude.children].some((selector) =>
    hasPseudoElementNodes(selector.children),
  )
}

/**
 * Check whether a rule holds a comment outside its declaration block.
 *
 * The block renderer keeps comments inside the block. A comment in the
 * selector or between the selector and the block would be lost when the rule
 * is rendered again.
 *
 * @param {SourceRange[]} comments - Comment ranges.
 * @param {import("css-tree").CssNode} rule - Style rule.
 * @returns {boolean} True when a comment lies outside the declaration block.
 */
function hasCommentOutsideBlock(comments, rule) {
  return comments.some(
    (comment) =>
      comment.start >= rule.loc.start.offset &&
      comment.end <= rule.loc.end.offset &&
      (comment.start < rule.block.loc.start.offset ||
        comment.end > rule.block.loc.end.offset),
  )
}

/**
 * Describe the remainder of a child selector that starts with a combinator.
 *
 * @param {string} code - CSS source text.
 * @param {import("css-tree").CssNode} childSelector - Child selector.
 * @param {import("css-tree").CssNode} combinator - Combinator node.
 * @param {import("css-tree").CssNode} next - First node after the combinator.
 * @returns {{kind: string, text: string}} Child selector remainder.
 */
function describeCombinatorRemainder(code, childSelector, combinator, next) {
  switch (combinator.name.trim()) {
    case "":
      return {
        kind: "descendant",
        text: code.slice(next.loc.start.offset, childSelector.loc.end.offset),
      }
    default:
      return {
        kind: "relative",
        text: code.slice(combinator.loc.start.offset, childSelector.loc.end.offset),
      }
  }
}

/**
 * Describe the remainder of a child selector after a parent selector.
 *
 * @param {string} code - CSS source text.
 * @param {import("css-tree").CssNode} childSelector - Child selector.
 * @param {import("css-tree").CssNode[]} childNodes - Child selector nodes.
 * @param {number} index - Index of the first node after the parent selector.
 * @returns {{kind: string, text: string} | null} Remainder, or null when incomplete.
 */
function describeSelectorRemainder(code, childSelector, childNodes, index) {
  const boundary = childNodes[index]

  switch (boundary.type) {
    case "Combinator": {
      const next = childNodes[index + 1]

      switch (next === undefined) {
        case true:
          return null
        default:
          return describeCombinatorRemainder(code, childSelector, boundary, next)
      }
    }
    default:
      return {
        kind: "compound",
        text: code.slice(boundary.loc.start.offset, childSelector.loc.end.offset),
      }
  }
}

/**
 * Match parent selector nodes against the start of a child selector.
 *
 * @param {string} code - CSS source text.
 * @param {import("css-tree").CssNode[]} parentNodes - Parent selector nodes.
 * @param {import("css-tree").CssNode} childSelector - Child selector.
 * @returns {{kind: string, text: string} | null} Remainder, or null without a match.
 */
function matchSelectorPrefix(code, parentNodes, childSelector) {
  const childNodes = [...childSelector.children]

  switch (true) {
    case parentNodes.length >= childNodes.length:
      return null
    case !parentNodes.every((node, index) =>
      isEqualSelectorNode(node, childNodes[index]),
    ):
      return null
    default:
      return describeSelectorRemainder(
        code,
        childSelector,
        childNodes,
        parentNodes.length,
      )
  }
}

/**
 * Render the remainder of a child selector as a nested selector.
 *
 * @param {{kind: string, text: string}} remainder - Child selector remainder.
 * @returns {string} Nested selector.
 */
function renderNestedSelector(remainder) {
  switch (remainder.kind) {
    case "descendant":
      return remainder.text
    case "relative":
      return `& ${remainder.text}`
    default:
      return `&${remainder.text}`
  }
}

/**
 * Count the backslashes that end a string.
 *
 * @param {string} text - CSS source text.
 * @returns {number} Number of trailing backslashes.
 */
function countTrailingBackslashes(text) {
  switch (text.endsWith("\\")) {
    case true:
      return countTrailingBackslashes(text.slice(0, -1)) + 1
    default:
      return 0
  }
}

/**
 * Check whether a character is escaped by a preceding backslash.
 *
 * @param {string} text - CSS source text.
 * @param {number} index - Index of the character to inspect.
 * @returns {boolean} True when the character is escaped.
 */
function isEscapedCharacter(text, index) {
  return countTrailingBackslashes(text.slice(0, index)) % 2 === 1
}

/**
 * Remove trailing whitespace that is not part of an escape.
 *
 * @param {string} text - Declaration source text.
 * @returns {string} Text without insignificant trailing whitespace.
 */
function trimDeclarationText(text) {
  switch (true) {
    case !cssWhitespaceCharacters.has(text.at(-1)):
      return text
    case isEscapedCharacter(text, text.length - 1):
      return text
    default:
      return trimDeclarationText(text.slice(0, -1))
  }
}

/**
 * Build the nested selector list that replaces a child selector list.
 *
 * @param {string} code - CSS source text.
 * @param {import("css-tree").CssNode[]} parentSelectors - Parent selectors.
 * @param {import("css-tree").CssNode} child - Child style rule.
 * @param {SourceRange[]} comments - Comment ranges.
 * @returns {string | null} Nested selector list, or null when the rules cannot nest.
 */
function findNestedPreludeForSelectors(code, parentSelectors, child, comments) {
  switch (true) {
    case hasCommentOutsideBlock(comments, child):
      return null
    case new Set(parentSelectors.map((selector) => generate(selector))).size !==
      parentSelectors.length:
      return null
    default:
      break
  }

  const childSelectors = [...child.prelude.children]

  switch (true) {
    case new Set(childSelectors.map((selector) => generate(selector))).size !==
      childSelectors.length:
      return null
    default:
      break
  }

  const parentSpecificities = parentSelectors.map(calculateSpecificity)

  switch (true) {
    case parentSpecificities.some((specificity) => specificity === null):
      return null
    case !parentSpecificities.every((specificity) =>
      isEqualSpecificity(specificity, parentSpecificities[0]),
    ):
      return null
    default:
      break
  }

  const matches = childSelectors.map((selector) => ({
    parents: parentSelectors
      .map((parentSelector) => ({
        parentSelector,
        remainder: matchSelectorPrefix(code, [...parentSelector.children], selector),
      }))
      .filter(({ remainder }) => remainder !== null),
  }))

  switch (true) {
    case matches.some(({ parents }) => parents.length !== 1):
      return null
    default:
      break
  }

  const suffixes = parentSelectors.map((parentSelector) => ({
    parentSelector,
    remainders: matches
      .filter(({ parents }) => parents[0].parentSelector === parentSelector)
      .map(({ parents }) => renderNestedSelector(parents[0].remainder)),
  }))
  const remainders = suffixes[0].remainders

  switch (true) {
    case suffixes.some(
      ({ remainders: candidate }) =>
        candidate.length !== remainders.length ||
        candidate.some((remainder, index) => remainder !== remainders[index]),
    ):
      return null
    default:
      return remainders.join(", ")
  }
}

/**
 * Build the nested selector list that replaces a child of a style rule.
 *
 * @param {string} code - CSS source text.
 * @param {import("css-tree").CssNode} parent - Parent style rule.
 * @param {import("css-tree").CssNode} child - Child style rule.
 * @param {SourceRange[]} comments - Comment ranges.
 * @returns {string | null} Nested selector list, or null when the rules cannot nest.
 */
function findNestedPrelude(code, parent, child, comments) {
  switch (true) {
    case hasCommentOutsideBlock(comments, parent):
      return null
    case hasPseudoElement(parent):
      return null
    default:
      return findNestedPreludeForSelectors(
        code,
        [...parent.prelude.children],
        child,
        comments,
      )
  }
}

/**
 * Count the leading nodes that a node array and a selector share.
 *
 * @param {import("css-tree").CssNode[]} leftNodes - Nodes of the first selector.
 * @param {import("css-tree").CssNode} right - Second selector.
 * @returns {number} Number of equal leading nodes.
 */
function countCommonPrefixNodes(leftNodes, right) {
  const rightNodes = [...right.children]
  const mismatch = leftNodes.findIndex(
    (node, index) =>
      rightNodes[index] === undefined || !isEqualSelectorNode(node, rightNodes[index]),
  )

  switch (mismatch) {
    case -1:
      return Math.min(leftNodes.length, rightNodes.length)
    default:
      return mismatch
  }
}

/**
 * Drop trailing combinators from selector nodes.
 *
 * @param {import("css-tree").CssNode[]} nodes - Selector nodes.
 * @returns {import("css-tree").CssNode[]} Nodes without a trailing combinator.
 */
function trimTrailingCombinators(nodes) {
  switch (nodes.at(-1)?.type) {
    case "Combinator":
      return trimTrailingCombinators(nodes.slice(0, -1))
    default:
      return nodes
  }
}

/**
 * Find the smallest common prefix length between two selector lists.
 *
 * @param {import("css-tree").CssNode[]} leftSelectors - Selectors of the first rule.
 * @param {import("css-tree").CssNode[]} rightSelectors - Selectors of the second rule.
 * @returns {number} Smallest common prefix length.
 */
function findSmallestCommonPrefixLength(leftSelectors, rightSelectors) {
  const referenceNodes = [...leftSelectors[0].children]

  return [...leftSelectors, ...rightSelectors].reduce(
    (smallest, selector) =>
      Math.min(smallest, countCommonPrefixNodes(referenceNodes, selector)),
    Infinity,
  )
}

/**
 * Find the selector prefix shared by two selector lists.
 *
 * @param {import("css-tree").CssNode[]} firstSelectors - Selectors of the first rule.
 * @param {import("css-tree").CssNode[]} secondSelectors - Selectors of the second rule.
 * @returns {import("css-tree").CssNode[] | null} Shared nodes, or null without a prefix.
 */
function findSharedPrefixNodesForSelectors(firstSelectors, secondSelectors) {
  const length = findSmallestCommonPrefixLength(firstSelectors, secondSelectors)
  const nodes = trimTrailingCombinators(
    [...firstSelectors[0].children].slice(0, length),
  )
  const selectors = [...firstSelectors, ...secondSelectors]

  switch (true) {
    case nodes.length === 0:
      return null
    case selectors.some((selector) => selector.children.size <= nodes.length):
      return null
    case hasPseudoElementNodes(nodes):
      return null
    case calculateNodesSpecificity(nodes) === null:
      return null
    default:
      return nodes
  }
}

/**
 * Find the selector prefix shared by two style rules.
 *
 * @param {import("css-tree").CssNode} first - First style rule.
 * @param {import("css-tree").CssNode | undefined} second - Second style rule.
 * @returns {import("css-tree").CssNode[] | null} Shared nodes, or null without a prefix.
 */
function findSharedPrefixNodes(first, second) {
  switch (true) {
    case second === undefined:
      return null
    case !isPlainRule(second):
      return null
    default:
      return findSharedPrefixNodesForSelectors(
        [...first.prelude.children],
        [...second.prelude.children],
      )
  }
}

/**
 * Create a selector node from shared selector nodes.
 *
 * @param {import("css-tree").CssNode[]} nodes - Shared selector nodes.
 * @returns {import("css-tree").CssNode} Selector node.
 */
function createPrefixSelector(nodes) {
  return {
    type: "Selector",
    loc: {
      start: nodes[0].loc.start,
      end: nodes.at(-1).loc.end,
    },
    children: nodes,
  }
}

/**
 * Read the selectors that a group was built from.
 *
 * @param {Object} group - Group to inspect.
 * @returns {import("css-tree").CssNode[]} Selectors of the group.
 */
function findGroupSelectors(group) {
  switch (group.node) {
    case null:
      return [group.selector]
    default:
      return [...group.node.prelude.children]
  }
}

/**
 * Find the selector and prelude of a deeper shared prefix.
 *
 * @param {string} code - CSS source text.
 * @param {import("css-tree").CssNode[]} parentSelectors - Selectors of the parent group.
 * @param {import("css-tree").CssNode[]} nodes - Shared selector nodes.
 * @returns {{selector: import("css-tree").CssNode, prelude: string} | null} Prefix data, or null when the prefix cannot nest.
 */
function findPrefixData(code, parentSelectors, nodes) {
  const selector = createPrefixSelector(nodes)
  const preludes = parentSelectors.map((parentSelector) => {
    const remainder = matchSelectorPrefix(code, [...parentSelector.children], selector)

    switch (remainder) {
      case null:
        return null
      default:
        return renderNestedSelector(remainder)
    }
  })

  switch (true) {
    case preludes.some((prelude) => prelude === null):
      return null
    default:
      return { selector, prelude: preludes[0] }
  }
}

/**
 * Rebase a group onto a deeper selector prefix.
 *
 * @param {string} code - CSS source text.
 * @param {Object} group - Group to rebase.
 * @param {import("css-tree").CssNode} selector - Deeper prefix selector.
 * @param {SourceRange[]} comments - Comment ranges.
 * @returns {Object} Copy with the nested prelude.
 */
function rebaseGroup(code, group, selector, comments) {
  switch (group.node) {
    case null: {
      const remainder = matchSelectorPrefix(
        code,
        [...selector.children],
        group.selector,
      )

      return { ...group, prelude: renderNestedSelector(remainder) }
    }
    default: {
      const prelude = findNestedPreludeForSelectors(
        code,
        [selector],
        group.node,
        comments,
      )

      return { ...group, prelude }
    }
  }
}

/**
 * Rewrites flat stylesheets to use CSS nesting.
 *
 * Only adjacent rules are nested, so the cascade order stays the same. Adjacent
 * rules that share a selector prefix nest under that prefix. Rules without a
 * nested child keep their original text.
 */
class NestingModernizer {
  #ast
  #code
  #comments
  #indentUnit
  #lineEnding

  /**
   * @param {string} code - CSS source text.
   * @param {import("css-tree").CssNode} ast - Parsed CSS syntax tree.
   * @param {SourceRange[]} comments - Comment ranges.
   */
  constructor(code, ast, comments) {
    this.#code = code
    this.#ast = ast
    this.#comments = comments
    this.#indentUnit = detectIndentUnit(code)
    this.#lineEnding = code.includes("\r\n") ? "\r\n" : "\n"
  }

  /**
   * Nest adjacent rules that share a selector prefix.
   *
   * @returns {string} Transformed CSS source.
   */
  nest() {
    return this.#renderChildren(this.#ast.children, 0, this.#code.length)
  }

  /**
   * Render the children of a stylesheet or at-rule block.
   *
   * @param {Iterable<import("css-tree").CssNode>} children - Child nodes.
   * @param {number} contentStart - Offset of the first character inside the block.
   * @param {number} contentEnd - Offset of the closing brace, or the source end.
   * @returns {string} Rendered block content.
   */
  #renderChildren(children, contentStart, contentEnd) {
    const rendered = this.#groupChildren([...children]).reduce(
      (state, item) => {
        const range = this.#itemRange(item)

        return {
          text:
            state.text +
            this.#code.slice(state.cursor, range.start) +
            this.#renderItem(item),
          cursor: range.end,
        }
      },
      { text: "", cursor: contentStart },
    )

    return rendered.text + this.#code.slice(rendered.cursor, contentEnd)
  }

  /**
   * Group adjacent rules that can be nested.
   *
   * @param {import("css-tree").CssNode[]} children - Child nodes.
   * @returns {Array<{kind: string, node?: import("css-tree").CssNode, group?: Object}>} Items to render.
   */
  #groupChildren(children) {
    return children.reduce(
      (state, child, index) => this.#groupChild(state, child, children[index + 1]),
      { items: [], stack: [], lastRuleEnd: null },
    ).items
  }

  /**
   * Add one child node to the grouping state.
   *
   * @param {Object} state - Grouping state.
   * @param {import("css-tree").CssNode} child - Child node.
   * @param {import("css-tree").CssNode} [next] - Next sibling node.
   * @returns {Object} Updated grouping state.
   */
  #groupChild(state, child, next) {
    const match = this.#findMatch(state, child)

    switch (true) {
      case match !== null:
        return this.#addMatch(state, child, match)
      default:
        break
    }

    switch (isPlainRule(child)) {
      case true:
        return this.#startGroup(state, child, next)
      default:
        return {
          items: [...state.items, { kind: "node", node: child }],
          stack: [],
          lastRuleEnd: null,
        }
    }
  }

  /**
   * Add a rule to its matching group.
   *
   * @param {Object} state - Grouping state.
   * @param {import("css-tree").CssNode} child - Child node.
   * @param {{group: Object, prelude: string, stackLength: number}} match - Matching group.
   * @returns {Object} Updated grouping state.
   */
  #addMatch(state, child, match) {
    const group = {
      node: child,
      prelude: match.prelude,
      children: [],
      leadingComments: this.#commentsBetween(state.lastRuleEnd, child.loc.start.offset),
    }
    const nested = this.#findNestedPrefix(match.group, child)

    switch (nested) {
      case null:
        match.group.children.push(group)

        return {
          items: state.items,
          stack: [...state.stack.slice(0, match.stackLength), group],
          lastRuleEnd: child.loc.end.offset,
        }
      default: {
        const nestedChild = { ...group, prelude: nested.childPrelude }
        const parent = {
          ...nested.parent,
          children: [nested.previous, nestedChild],
        }

        match.group.children.splice(-1, 1, parent)

        return {
          items: state.items,
          stack: [...state.stack.slice(0, match.stackLength), parent, nestedChild],
          lastRuleEnd: child.loc.end.offset,
        }
      }
    }
  }

  /**
   * Wrap the last child of a group and a rule in a deeper shared prefix.
   *
   * @param {Object} group - Matching group.
   * @param {import("css-tree").CssNode} child - Child style rule.
   * @returns {{parent: Object, previous: Object, childPrelude: string} | null} Nested group data, or null without a deeper prefix.
   */
  #findNestedPrefix(group, child) {
    const previous = group.children.at(-1)

    switch (previous) {
      case undefined:
        return null
      default:
        break
    }

    const nodes = findSharedPrefixNodesForSelectors(findGroupSelectors(previous), [
      ...child.prelude.children,
    ])

    switch (nodes) {
      case null:
        return null
      default:
        break
    }

    const prefix = findPrefixData(this.#code, findGroupSelectors(group), nodes)

    switch (prefix) {
      case null:
        return null
      default:
        break
    }

    const prelude = findNestedPreludeForSelectors(
      this.#code,
      [prefix.selector],
      child,
      this.#comments,
    )
    const rebased = rebaseGroup(this.#code, previous, prefix.selector, this.#comments)

    return {
      parent: {
        node: null,
        selector: prefix.selector,
        prelude: prefix.prelude,
        leadingComments: previous.leadingComments,
      },
      previous: { ...rebased, leadingComments: [] },
      childPrelude: prelude,
    }
  }

  /**
   * Start a group from a rule or from a selector prefix shared with the next rule.
   *
   * @param {Object} state - Grouping state.
   * @param {import("css-tree").CssNode} child - Style rule.
   * @param {import("css-tree").CssNode} [next] - Next sibling node.
   * @returns {Object} Updated grouping state.
   */
  #startGroup(state, child, next) {
    const prefix = this.#findPrefixGroup(child, next)

    switch (prefix) {
      case null: {
        const group = {
          node: child,
          start: child.loc.start.offset,
          prelude: this.#code.slice(
            child.prelude.loc.start.offset,
            child.prelude.loc.end.offset,
          ),
          children: [],
          leadingComments: [],
        }

        return {
          items: [...state.items, { kind: "group", group }],
          stack: [group],
          lastRuleEnd: child.loc.end.offset,
        }
      }
      default: {
        const group = {
          node: null,
          selector: prefix.selector,
          start: child.loc.start.offset,
          prelude: prefix.prelude,
          children: [
            {
              node: child,
              prelude: prefix.firstPrelude,
              children: [],
              leadingComments: [],
            },
          ],
          leadingComments: [],
        }

        return {
          items: [...state.items, { kind: "group", group }],
          stack: [group],
          lastRuleEnd: child.loc.end.offset,
        }
      }
    }
  }

  /**
   * Find a selector prefix that a rule shares with the next rule.
   *
   * @param {import("css-tree").CssNode} child - Style rule.
   * @param {import("css-tree").CssNode} [next] - Next sibling node.
   * @returns {{selector: import("css-tree").CssNode, prelude: string, firstPrelude: string} | null} Prefix group data.
   */
  #findPrefixGroup(child, next) {
    const nodes = findSharedPrefixNodes(child, next)

    switch (nodes) {
      case null:
        return null
      default: {
        const selector = createPrefixSelector(nodes)
        const firstPrelude = findNestedPreludeForSelectors(
          this.#code,
          [selector],
          child,
          this.#comments,
        )
        const nextPrelude = findNestedPreludeForSelectors(
          this.#code,
          [selector],
          next,
          this.#comments,
        )

        switch (true) {
          case firstPrelude === null:
          case nextPrelude === null:
            return null
          default:
            return {
              selector,
              firstPrelude,
              prelude: this.#code.slice(
                nodes[0].loc.start.offset,
                nodes.at(-1).loc.end.offset,
              ),
            }
        }
      }
    }
  }

  /**
   * Find the deepest group that can absorb a child rule.
   *
   * @param {Object} state - Grouping state.
   * @param {import("css-tree").CssNode} child - Child node.
   * @returns {{group: Object, prelude: string, stackLength: number} | null} Matching group.
   */
  #findMatch(state, child) {
    switch (true) {
      case state.lastRuleEnd === null:
        return null
      case !isPlainRule(child):
        return null
      default:
        break
    }

    const preludes = state.stack.map((group) => this.#findGroupPrelude(group, child))
    const index = preludes.findLastIndex((prelude) => prelude !== null)

    switch (index) {
      case -1:
        return null
      default:
        return {
          group: state.stack[index],
          prelude: preludes[index],
          stackLength: index + 1,
        }
    }
  }

  /**
   * Find the nested prelude of a child rule for a group.
   *
   * @param {Object} group - Group candidate.
   * @param {import("css-tree").CssNode} child - Child style rule.
   * @returns {string | null} Nested prelude, or null when the rule does not fit.
   */
  #findGroupPrelude(group, child) {
    switch (group.node) {
      case null:
        return findNestedPreludeForSelectors(
          this.#code,
          [group.selector],
          child,
          this.#comments,
        )
      default:
        return findNestedPrelude(this.#code, group.node, child, this.#comments)
    }
  }

  /**
   * Read the source range a grouped item replaces.
   *
   * @param {Object} item - Group or untouched node.
   * @returns {{start: number, end: number}} Source range of the item.
   */
  #itemRange(item) {
    switch (item.kind) {
      case "group":
        return {
          start: item.group.start,
          end: findGroupEnd(item.group),
        }
      default:
        return {
          start: item.node.loc.start.offset,
          end: item.node.loc.end.offset,
        }
    }
  }

  /**
   * Render one grouped item.
   *
   * @param {Object} item - Group or untouched node.
   * @returns {string} Rendered item.
   */
  #renderItem(item) {
    switch (item.kind) {
      case "group":
        return this.#renderGroupItem(item.group)
      default:
        return this.#renderNode(item.node)
    }
  }

  /**
   * Render a group, or its original text when it did not absorb a child.
   *
   * @param {Object} group - Group to render.
   * @returns {string} Rendered group.
   */
  #renderGroupItem(group) {
    switch (group.children.length) {
      case 0:
        return this.#code.slice(group.node.loc.start.offset, group.node.loc.end.offset)
      default:
        return this.#renderGroup(group)
    }
  }

  /**
   * Render a rule with its nested children.
   *
   * @param {Object} group - Group to render.
   * @returns {string} Rendered rule.
   */
  #renderGroup(group) {
    const baseIndent = this.#lineIndent(group.start)
    const rendered = this.#renderRule(group, baseIndent)

    return rendered.slice(baseIndent.length)
  }

  /**
   * Render a rule and its descendants at the given indentation.
   *
   * @param {Object} group - Group to render.
   * @param {string} indent - Indentation of the rule.
   * @returns {string} Rendered rule.
   */
  #renderRule(group, indent) {
    const childIndent = indent + this.#indentUnit

    return [
      `${indent}${group.prelude} {`,
      ...this.#renderGroupEntries(group, childIndent),
      ...group.children.flatMap((child) => [
        ...child.leadingComments.map(
          (comment) => `${childIndent}${this.#commentText(comment)}`,
        ),
        this.#renderRule(child, childIndent),
      ]),
      `${indent}}`,
    ].join(this.#lineEnding)
  }

  /**
   * Render the declarations of a group.
   *
   * @param {Object} group - Group to render.
   * @param {string} indent - Indentation of the entries.
   * @returns {string[]} Rendered entries.
   */
  #renderGroupEntries(group, indent) {
    switch (group.node) {
      case null:
        return []
      default:
        return this.#renderBlockEntries(group.node.block, indent)
    }
  }

  /**
   * Render the declarations and comments of a block.
   *
   * @param {import("css-tree").CssNode} block - Declaration block.
   * @param {string} indent - Indentation of the entries.
   * @returns {string[]} Rendered entries.
   */
  #renderBlockEntries(block, indent) {
    const declarations = [...block.children]
    const standaloneComments = this.#comments.filter(
      (comment) =>
        comment.start >= block.loc.start.offset &&
        comment.end <= block.loc.end.offset &&
        !declarations.some(
          (declaration) =>
            comment.start >= declaration.loc.start.offset &&
            comment.end <= declaration.loc.end.offset,
        ),
    )
    const entries = [
      ...declarations.map((declaration) => ({
        start: declaration.loc.start.offset,
        text: this.#declarationText(declaration),
      })),
      ...standaloneComments.map((comment) => ({
        start: comment.start,
        text: this.#commentText(comment),
      })),
    ]

    return entries
      .toSorted((left, right) => left.start - right.start)
      .map((entry) => `${indent}${entry.text}`)
  }

  /**
   * Render a declaration with a terminating semicolon.
   *
   * @param {import("css-tree").CssNode} declaration - Declaration node.
   * @returns {string} Declaration text.
   */
  #declarationText(declaration) {
    return `${trimDeclarationText(
      this.#code.slice(declaration.loc.start.offset, declaration.loc.end.offset),
    )};`
  }

  /**
   * Render a comment.
   *
   * @param {SourceRange} comment - Comment range.
   * @returns {string} Comment text.
   */
  #commentText(comment) {
    return this.#code.slice(comment.start, comment.end).trim()
  }

  /**
   * Collect comments inside a range.
   *
   * @param {number} start - First offset to inspect.
   * @param {number} end - Offset after the last character to inspect.
   * @returns {SourceRange[]} Comments inside the range.
   */
  #commentsBetween(start, end) {
    return this.#comments.filter(
      (comment) => comment.start >= start && comment.end <= end,
    )
  }

  /**
   * Render an untouched node, descending into style rules and nestable at-rule blocks.
   *
   * @param {import("css-tree").CssNode} node - Syntax tree node.
   * @returns {string} Rendered node.
   */
  #renderNode(node) {
    switch (node.type) {
      case "Atrule":
        return this.#renderAtRule(node)
      case "Rule":
        return this.#renderWithNestedRules(node)
      default:
        return this.#code.slice(node.loc.start.offset, node.loc.end.offset)
    }
  }

  /**
   * Render an at-rule and nest the rules of a block that holds style rules.
   *
   * @param {import("css-tree").CssNode} atrule - At-rule node.
   * @returns {string} Rendered at-rule.
   */
  #renderAtRule(atrule) {
    switch (true) {
      case atrule.block === null:
        return this.#code.slice(atrule.loc.start.offset, atrule.loc.end.offset)
      case !styleRuleAtRules.has(atrule.name.toLowerCase()):
        return this.#code.slice(atrule.loc.start.offset, atrule.loc.end.offset)
      default:
        return this.#renderWithNestedRules(atrule)
    }
  }

  /**
   * Render a node and nest the rules of its block.
   *
   * @param {import("css-tree").CssNode} node - Rule or at-rule node with a block.
   * @returns {string} Rendered node.
   */
  #renderWithNestedRules(node) {
    const blockStart = node.block.loc.start.offset
    const closeBrace = this.#findClosingBrace(node.block)

    return (
      this.#code.slice(node.loc.start.offset, blockStart + 1) +
      this.#renderChildren(node.block.children, blockStart + 1, closeBrace) +
      this.#code.slice(closeBrace, node.loc.end.offset)
    )
  }

  /**
   * Find the closing brace of a block.
   *
   * An unterminated block ends after its last child, so a final brace belongs
   * to that child instead of the block.
   *
   * @param {import("css-tree").CssNode} block - Block node.
   * @returns {number} Offset of the closing brace, or the block end.
   */
  #findClosingBrace(block) {
    const blockEnd = block.loc.end.offset
    const lastChild = [...block.children].at(-1)

    switch (true) {
      case this.#code[blockEnd - 1] !== "}":
        return blockEnd
      case lastChild === undefined:
        return blockEnd - 1
      case blockEnd - 1 >= lastChild.loc.end.offset:
        return blockEnd - 1
      default:
        return blockEnd
    }
  }

  /**
   * Read the indentation of the line that holds an offset.
   *
   * @param {number} offset - Offset inside the line.
   * @returns {string} Leading whitespace of the line, or an empty string.
   */
  #lineIndent(offset) {
    const lineStart = this.#code.lastIndexOf("\n", offset - 1) + 1
    const prefix = this.#code.slice(lineStart, offset)

    return /^[ \t]*$/.test(prefix) ? prefix : ""
  }
}

/**
 * Detect the indentation unit used by the source text.
 *
 * @param {string} code - CSS source text.
 * @returns {string} One level of indentation.
 */
function detectIndentUnit(code) {
  const match = /^([ \t]+)\S/m.exec(code)

  switch (match) {
    case null:
      return "  "
    default:
      return match[1]
  }
}

/**
 * Find the source end of the last rule in a group.
 *
 * @param {Object} group - Group to inspect.
 * @returns {number} Offset after the last nested rule.
 */
function findGroupEnd(group) {
  switch (group.children.length) {
    case 0:
      return group.node.loc.end.offset
    default:
      return findGroupEnd(group.children[group.children.length - 1])
  }
}

/**
 * Nest adjacent rules that share a selector prefix.
 *
 * @param {string} code - CSS source text.
 * @returns {TransformResult} Nested CSS.
 */
export function cssNesting(code) {
  const { ast, comments } = parseCss(code)
  const nextCode = new NestingModernizer(code, ast, comments).nest()

  return { code: nextCode, modified: nextCode !== code }
}

cssNesting.baselineDate = new Date(Date.UTC(2023, 11, 11))
