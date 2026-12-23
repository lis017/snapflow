import com.sun.source.tree.*;
import com.sun.source.util.JavacTask;
import com.sun.source.util.TreeScanner;
import com.sun.source.util.Trees;

import javax.tools.DiagnosticCollector;
import javax.tools.JavaFileObject;
import javax.tools.ToolProvider;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

class TransactionPolicy {
    private static final String TRANSACTIONAL = "org.springframework.transaction.annotation.Transactional";
    private static final Map<String, String> TYPES = Map.of(
            "RestClient", "org.springframework.web.client.RestClient",
            "RestTemplate", "org.springframework.web.client.RestTemplate",
            "KafkaTemplate", "org.springframework.kafka.core.KafkaTemplate",
            "RabbitTemplate", "org.springframework.amqp.rabbit.core.RabbitTemplate",
            "RedisTemplate", "org.springframework.data.redis.core.RedisTemplate",
            "StringRedisTemplate", "org.springframework.data.redis.core.StringRedisTemplate");
    private static final Set<String> SEND = Set.of("send", "convertAndSend", "sendDefault", "sendAndReceive");
    private static final Set<String> HTTP = Set.of("exchange", "body", "toEntity", "toBodilessEntity",
            "getForObject", "getForEntity", "headForHeaders", "optionsForAllow", "postForEntity",
            "postForObject", "postForLocation", "patchForObject",
            "execute", "delete", "put");
    private static final Set<String> CACHE = Set.of("get", "set", "setIfAbsent", "setIfPresent",
            "delete", "expire", "increment", "decrement", "multiGet", "multiSet", "hasKey", "getExpire",
            "type", "unlink", "persist", "put", "putAll");
    private static final Set<String> POSSIBLE = Set.of("send", "convertAndSend", "postForEntity", "putForEntity");
    private record Declared(String type, VariableTree source) {}

    public static void main(String[] args) throws Exception {
        var compiler = ToolProvider.getSystemJavaCompiler();
        var diagnostics = new DiagnosticCollector<JavaFileObject>();
        try (var files = compiler.getStandardFileManager(diagnostics, null, StandardCharsets.UTF_8)) {
            var task = (JavacTask) compiler.getTask(null, files, diagnostics, List.of("-proc:none"), null,
                    files.getJavaFileObjectsFromStrings(List.of(args)));
            var units = task.parse();
            var positions = Trees.instance(task).getSourcePositions();
            for (var unit : units) {
                var imports = unit.getImports().stream().map(item -> item.getQualifiedIdentifier().toString()).toList();
                new TreeScanner<Void, AnnotationTree>() {
                    private Map<String, Declared> fields = Map.of();
                    private String owner = "";

                    @Override
                    public Void visitClass(ClassTree tree, AnnotationTree unused) {
                        var previous = fields;
                        var previousOwner = owner;
                        owner = owner + "." + tree.getSimpleName();
                        fields = new HashMap<>();
                        for (var member : tree.getMembers()) {
                            if (member instanceof VariableTree field) {
                                fields.put(field.getName().toString(), new Declared(type(field, imports), field));
                            }
                        }
                        super.visitClass(tree, annotation(tree.getModifiers(), imports));
                        fields = previous;
                        owner = previousOwner;
                        return null;
                    }

                    @Override
                    public Void visitMethod(MethodTree method, AnnotationTree classAnnotation) {
                        var methodAnnotation = annotation(method.getModifiers(), imports);
                        var effective = methodAnnotation == null ? classAnnotation : methodAnnotation;
                        if (effective == null || method.getBody() == null) return null;
                        String propagation = propagation(effective);
                        if (propagation.equals("NOT_SUPPORTED") || propagation.equals("NEVER")) return null;
                        String context = owner + "#" + method.getName() + method.getParameters().stream()
                                .map(param -> param.getType().toString().replaceAll("\\s+", "")).toList();
                        var scopes = new ArrayDeque<Map<String, Declared>>();
                        var parameters = new HashMap<String, Declared>();
                        for (var param : method.getParameters()) {
                            parameters.put(param.getName().toString(), new Declared(type(param, imports), param));
                        }
                        scopes.push(parameters);
                        new DirectCalls() {
                            private Void scoped(java.util.function.Supplier<Void> visit) {
                                scopes.push(new HashMap<>());
                                try {
                                    return visit.get();
                                } finally {
                                    scopes.pop();
                                }
                            }

                            @Override public Void visitBlock(BlockTree tree, Void unused) {
                                return scoped(() -> super.visitBlock(tree, unused));
                            }
                            @Override public Void visitForLoop(ForLoopTree tree, Void unused) {
                                return scoped(() -> super.visitForLoop(tree, unused));
                            }
                            @Override public Void visitEnhancedForLoop(EnhancedForLoopTree tree, Void unused) {
                                scan(tree.getExpression(), unused);
                                return scoped(() -> {
                                    scan(tree.getVariable(), unused);
                                    return scan(tree.getStatement(), unused);
                                });
                            }
                            @Override public Void visitTry(TryTree tree, Void unused) {
                                scoped(() -> {
                                    scan(tree.getResources(), unused);
                                    return scan(tree.getBlock(), unused);
                                });
                                scan(tree.getCatches(), unused);
                                return scan(tree.getFinallyBlock(), unused);
                            }
                            @Override public Void visitCatch(CatchTree tree, Void unused) {
                                return scoped(() -> super.visitCatch(tree, unused));
                            }
                            @Override public Void visitSwitch(SwitchTree tree, Void unused) {
                                return scoped(() -> super.visitSwitch(tree, unused));
                            }
                            @Override public Void visitVariable(VariableTree tree, Void unused) {
                                super.visitVariable(tree, unused);
                                scopes.peek().put(tree.getName().toString(), new Declared(type(tree, imports), tree));
                                return null;
                            }

                            private Declared lookup(String root, boolean thisQualified) {
                                if (!thisQualified) {
                                    for (var scope : scopes) {
                                        if (scope.containsKey(root)) return scope.get(root);
                                    }
                                }
                                return fields.get(root);
                            }

                            @Override
                            public Void visitMethodInvocation(MethodInvocationTree call, Void unused) {
                                if (call.getMethodSelect() instanceof MemberSelectTree select) {
                                    String root = receiver(select.getExpression());
                                    var declaration = lookup(root, select.getExpression().toString().startsWith("this."));
                                    String declared = declaration == null ? "" : declaration.type();
                                    String methodName = select.getIdentifier().toString();
                                    int level = severity(declared, methodName, select.getExpression());
                                    if (level >= 0) {
                                        if (propagation.equals("SUPPORTS")) level = 2;
                                        long from = unit.getLineMap().getLineNumber(positions.getStartPosition(unit, call));
                                        long to = unit.getLineMap().getLineNumber(positions.getEndPosition(unit, call) - 1);
                                        long annotationFrom = unit.getLineMap().getLineNumber(positions.getStartPosition(unit, effective));
                                        long annotationTo = unit.getLineMap().getLineNumber(positions.getEndPosition(unit, effective) - 1);
                                        long declarationFrom = declaration == null ? 0 : unit.getLineMap()
                                                .getLineNumber(positions.getStartPosition(unit, declaration.source()));
                                        long declarationTo = declaration == null ? 0 : unit.getLineMap()
                                                .getLineNumber(positions.getEndPosition(unit, declaration.source()) - 1);
                                        String file = java.nio.file.Path.of(unit.getSourceFile().toUri()).getFileName().toString();
                                        System.out.printf("%s\t%d\t%d\t%d\t%d\t%d\t%d\t%d\t%s\t%s\t%s\t%s%n", file, level, from, to,
                                                annotationFrom, annotationTo, declarationFrom, declarationTo,
                                                declared.isEmpty() ? "unresolved" : declared, methodName, context, root);
                                    }
                                }
                                return super.visitMethodInvocation(call, unused);
                            }
                        }.scan(method.getBody(), null);
                        return null;
                    }
                }.scan(unit, null);
            }
            if (diagnostics.getDiagnostics().stream().anyMatch(d -> d.getKind() == javax.tools.Diagnostic.Kind.ERROR)) {
                throw new IllegalArgumentException("A changed Java source could not be parsed");
            }
        }
    }

    private static class DirectCalls extends TreeScanner<Void, Void> {
        @Override public Void visitClass(ClassTree tree, Void unused) { return null; }
        @Override public Void visitLambdaExpression(LambdaExpressionTree tree, Void unused) { return null; }
    }

    private static AnnotationTree annotation(ModifiersTree modifiers, List<String> imports) {
        for (var a : modifiers.getAnnotations()) {
            String name = a.getAnnotationType().toString();
            if (name.equals(TRANSACTIONAL) || (name.equals("Transactional") && imported(imports, TRANSACTIONAL))) return a;
        }
        return null;
    }

    private static boolean imported(List<String> imports, String type) {
        return imports.contains(type) || imports.contains(type.substring(0, type.lastIndexOf('.') + 1) + "*");
    }

    private static String propagation(AnnotationTree annotation) {
        for (var argument : annotation.getArguments()) {
            if (argument instanceof AssignmentTree assignment && assignment.getVariable().toString().equals("propagation")) {
                String value = assignment.getExpression().toString();
                return value.substring(value.lastIndexOf('.') + 1);
            }
        }
        return "REQUIRED";
    }

    private static String type(VariableTree field, List<String> imports) {
        if (field.getType() == null) return "";
        String declared = field.getType() instanceof ParameterizedTypeTree generic ? generic.getType().toString() : field.getType().toString();
        for (var entry : TYPES.entrySet()) {
            if (declared.equals(entry.getValue()) || (declared.equals(entry.getKey()) && imported(imports, entry.getValue()))) {
                return entry.getKey();
            }
        }
        return "";
    }

    private static String receiver(ExpressionTree tree) {
        return switch (tree) {
            case IdentifierTree id -> id.getName().toString();
            case MemberSelectTree select -> select.getExpression().toString().equals("this") ? select.getIdentifier().toString() : "";
            case MethodInvocationTree call -> call.getMethodSelect() instanceof MemberSelectTree select
                    ? receiver(select.getExpression()) : "";
            default -> "";
        };
    }

    private static boolean hasRetrieve(ExpressionTree expression) {
        return expression instanceof MethodInvocationTree call && call.getMethodSelect() instanceof MemberSelectTree select
                && (select.getIdentifier().toString().equals("retrieve") || hasRetrieve(select.getExpression()));
    }

    private static int severity(String type, String method, ExpressionTree receiver) {
        if ((type.equals("KafkaTemplate") || type.equals("RabbitTemplate")) && SEND.contains(method)) return 0;
        if (type.equals("RestClient") && (method.equals("exchange")
                || (Set.of("body", "toEntity", "toBodilessEntity").contains(method) && hasRetrieve(receiver)))) return 1;
        if (type.equals("RestTemplate") && HTTP.contains(method)) return 1;
        if ((type.equals("RedisTemplate") || type.equals("StringRedisTemplate")) && CACHE.contains(method)) return 1;
        return type.isEmpty() && POSSIBLE.contains(method) ? 2 : -1;
    }
}
