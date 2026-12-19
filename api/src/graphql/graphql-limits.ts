import {
  ASTVisitor,
  FragmentDefinitionNode,
  GraphQLError,
  Kind,
  SelectionSetNode,
  ValidationContext,
} from 'graphql';

export const MAX_QUERY_DEPTH = 10;
export const MAX_QUERY_COMPLEXITY = 100;

function collectFragments(
  context: ValidationContext,
): Map<string, FragmentDefinitionNode> {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of context.getDocument().definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    }
  }
  return fragments;
}

function measureSelectionSetDepth(
  selectionSet: SelectionSetNode | undefined,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>,
): number {
  if (!selectionSet) return 0;

  let maxChild = 0;
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const childDepth = measureSelectionSetDepth(
        selection.selectionSet,
        fragments,
        visitedFragments,
      );
      maxChild = Math.max(maxChild, 1 + childDepth);
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const childDepth = measureSelectionSetDepth(
        selection.selectionSet,
        fragments,
        visitedFragments,
      );
      maxChild = Math.max(maxChild, childDepth);
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = selection.name.value;
      if (visitedFragments.has(fragName)) continue;
      const frag = fragments.get(fragName);
      if (frag) {
        visitedFragments.add(fragName);
        const childDepth = measureSelectionSetDepth(
          frag.selectionSet,
          fragments,
          visitedFragments,
        );
        visitedFragments.delete(fragName);
        maxChild = Math.max(maxChild, childDepth);
      }
    }
  }
  return maxChild;
}

function measureSelectionSetComplexity(
  selectionSet: SelectionSetNode | undefined,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>,
): number {
  if (!selectionSet) return 0;

  let total = 0;
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      total +=
        1 +
        measureSelectionSetComplexity(
          selection.selectionSet,
          fragments,
          visitedFragments,
        );
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      total += measureSelectionSetComplexity(
        selection.selectionSet,
        fragments,
        visitedFragments,
      );
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = selection.name.value;
      if (visitedFragments.has(fragName)) continue;
      const frag = fragments.get(fragName);
      if (frag) {
        visitedFragments.add(fragName);
        total += measureSelectionSetComplexity(
          frag.selectionSet,
          fragments,
          visitedFragments,
        );
        visitedFragments.delete(fragName);
      }
    }
  }
  return total;
}

/**
 * GraphQL validation rule that rejects operations exceeding `maxDepth`.
 */
export function depthLimitRule(maxDepth = MAX_QUERY_DEPTH) {
  return (context: ValidationContext): ASTVisitor => {
    const fragments = collectFragments(context);
    return {
      OperationDefinition(node) {
        const depth = measureSelectionSetDepth(
          node.selectionSet,
          fragments,
          new Set<string>(),
        );
        if (depth > maxDepth) {
          context.reportError(
            new GraphQLError(
              `Query depth of ${depth} exceeds maximum allowed depth of ${maxDepth}.`,
              { nodes: node },
            ),
          );
        }
      },
    };
  };
}

/**
 * GraphQL validation rule that rejects operations exceeding `maxComplexity`.
 */
export function complexityLimitRule(maxComplexity = MAX_QUERY_COMPLEXITY) {
  return (context: ValidationContext): ASTVisitor => {
    const fragments = collectFragments(context);
    return {
      OperationDefinition(node) {
        const complexity = measureSelectionSetComplexity(
          node.selectionSet,
          fragments,
          new Set<string>(),
        );
        if (complexity > maxComplexity) {
          context.reportError(
            new GraphQLError(
              `Query complexity of ${complexity} exceeds maximum allowed complexity of ${maxComplexity}.`,
              { nodes: node },
            ),
          );
        }
      },
    };
  };
}
