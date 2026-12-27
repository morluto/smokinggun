// One parser, input buffer and live tree per worker process.
// Frames contain a grammar name and byte length, then exactly that many UTF-8
// bytes.
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <tree_sitter/api.h>

#define GRAMMARS(X)                                                            \
  X(c)                                                                         \
  X(c_sharp) X(cpp) X(go) X(java) X(javascript) X(kotlin) X(php) X(python)     \
      X(ruby) X(rust) X(swift) X(tsx) X(typescript)
#define DECLARE(g) extern const TSLanguage *tree_sitter_##g(void);
GRAMMARS(DECLARE)

static TSParser *parser;
static TSTree *tree;
static TSTreeCursor cursor;
static TSNode node;
static char *source;
static uint32_t depth;
static bool js;

static const TSLanguage *language(const char *name) {
#define SELECT(g)                                                              \
  if (!strcmp(name, #g))                                                       \
    return tree_sitter_##g();
  GRAMMARS(SELECT)
  return NULL;
}

int32_t sg_read(void) {
  char line[80], name[32];
  unsigned length;
  if (!fgets(line, sizeof line, stdin))
    return feof(stdin) ? 0 : -1;
  if (sscanf(line, "%31s %u", name, &length) != 2 || length > 64 * 1024 * 1024)
    return -1;
  source = malloc((size_t)length + 1);
  if (!source || fread(source, 1, length, stdin) != length)
    return -1;
  if (!parser)
    parser = ts_parser_new();
  const TSLanguage *lang = language(name);
  if (!lang || !parser || !ts_parser_set_language(parser, lang))
    return -1;
  js = !strcmp(name, "javascript") || !strcmp(name, "typescript") ||
       !strcmp(name, "tsx");
  tree = ts_parser_parse_string(parser, NULL, source, length);
  if (!tree)
    return -1;
  node = ts_tree_root_node(tree);
  cursor = ts_tree_cursor_new(node);
  depth = 0;
  return ts_node_has_error(node) ? 2 : 1;
}

void sg_finish(int32_t status) {
  ts_tree_cursor_delete(&cursor);
  ts_tree_delete(tree);
  free(source);
  printf("=%d\n", status);
}

void sg_close(void) {
  if (parser)
    ts_parser_delete(parser);
}

// Iterative preorder. Ignore unnamed punctuation just like namedChildren in the
// JS binding.
uint32_t sg_next(void) {
  if (ts_tree_cursor_goto_first_child(&cursor)) {
    ++depth;
    node = ts_tree_cursor_current_node(&cursor);
    if (ts_node_is_named(node))
      return depth;
  }
  while (depth) {
    if (ts_tree_cursor_goto_next_sibling(&cursor)) {
      node = ts_tree_cursor_current_node(&cursor);
      if (ts_node_is_named(node))
        return depth;
    } else {
      ts_tree_cursor_goto_parent(&cursor);
      --depth;
    }
  }
  return 0;
}

const char *sg_kind(void) { return ts_node_type(node); }
const char *sg_field(void) {
  const char *name = ts_tree_cursor_current_field_name(&cursor);
  return name ? name : "";
}
bool sg_js(void) { return js; }
void sg_emit(uint32_t rule) {
  printf("%u %u\n", rule, ts_node_start_point(node).row + 1);
}

static TSNode field(TSNode n, const char *key) {
  return ts_node_child_by_field_name(n, key, strlen(key));
}
static bool is(TSNode n, const char *key) {
  return !ts_node_is_null(n) && !strcmp(ts_node_type(n), key);
}
static const char *identifier(TSNode n, bool lower) {
  static char word[32];
  if (ts_node_is_null(n))
    return "";
  unsigned start = ts_node_start_byte(n), len = ts_node_end_byte(n) - start;
  if (len >= sizeof word)
    return "";
  for (unsigned i = 0; i < len; ++i) {
    unsigned char c = source[start + i];
    if (!c || c > 127)
      return "";
    word[i] = lower ? tolower(c) : c;
  }
  word[len] = 0;
  return word;
}

bool sg_membership(void) {
  uint32_t count = ts_node_child_count(node);
  for (uint32_t i = 0; i < count; ++i) {
    TSNode op = ts_node_child(node, i);
    if (is(op, "in") || is(op, "not in"))
      return true;
  }
  return false;
}

static bool arguments(TSNode n) {
  return is(n, "arguments") || is(n, "argument_list") ||
         is(n, "value_arguments");
}

const char *sg_callee(void) {
  TSNode n = field(node, "function");
  if (ts_node_is_null(n))
    n = field(node, "name");
  if (ts_node_is_null(n))
    n = field(node, "method");
  if (ts_node_is_null(n))
    n = field(node, "callee");
  if (ts_node_is_null(n)) {
    n = ts_node_named_child(node, 0);
    while (arguments(n))
      n = ts_node_next_named_sibling(n);
  }
  if (ts_node_is_null(n) || is(n, "subscript_expression"))
    return "";
  // Search right to left, skipping argument lists and nested calls.
  TSTreeCursor walk = ts_tree_cursor_new(n);
  const char *result = "";
  for (;;) {
    TSNode item = ts_tree_cursor_current_node(&walk);
    if (is(item, "identifier") || is(item, "property_identifier") ||
        is(item, "field_identifier") || is(item, "method_identifier") ||
        is(item, "simple_identifier") || is(item, "name") ||
        is(item, "constant")) {
      result = identifier(item, true);
      break;
    }
    if (ts_node_is_named(item) && !arguments(item) && !is(item, "call") &&
        !is(item, "call_expression") && !is(item, "method_invocation") &&
        !is(item, "call_expression_statement") &&
        !is(item, "invocation_expression") &&
        !is(item, "function_call_expression") &&
        ts_tree_cursor_goto_last_child(&walk))
      continue;
    while (!ts_tree_cursor_goto_previous_sibling(&walk)) {
      if (!ts_tree_cursor_goto_parent(&walk))
        goto done;
    }
  }
done:
  ts_tree_cursor_delete(&walk);
  return result;
}

const char *sg_callback(void) {
  TSNode expression = node, parent = ts_node_parent(node);
  while (is(parent, "parenthesized_expression")) {
    expression = parent;
    parent = ts_node_parent(parent);
  }
  if (is(parent, "call_expression") &&
      ts_node_eq(field(parent, "function"), expression))
    return "()";
  if (!is(parent, "arguments"))
    return "";
  TSNode first = ts_node_named_child(parent, 0);
  while (!ts_node_is_null(first) && ts_node_is_extra(first))
    first = ts_node_next_named_sibling(first);
  if (!ts_node_eq(first, expression))
    return "";
  TSNode call = ts_node_parent(parent);
  if (ts_node_is_null(call))
    return "";
  TSNode fn = field(call, "function");
  return ts_node_is_null(fn) ? "" : identifier(field(fn, "property"), false);
}
