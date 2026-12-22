import com.sun.source.tree.*;
import com.sun.source.util.JavacTask;
import com.sun.source.util.TreeScanner;
import com.sun.source.util.Trees;

import javax.tools.DiagnosticCollector;
import javax.tools.JavaFileObject;
import javax.tools.ToolProvider;
import java.nio.charset.StandardCharsets;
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
            "getForObject", "getForEntity", "postForEntity", "postForObject", "postForLocation", "execute", "delete", "put");
    private static final Set<String> CACHE = Set.of("get", "set", "setIfAbsent", "setIfPresent",
            "delete", "expire", "increment", "decrement", "multiGet", "multiSet");
    private static final Set<String> POSSIBLE = Set.of("send", "convertAndSend", "postForEntity", "putForEntity");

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
                    private Map<String, String> fields = Map.of();

                    @Override
                    public Void visitClass(ClassTree tree, AnnotationTree unused) {
                        var previous = fields;
                        fields = new HashMap<>();
                        for (var member : tree.getMembers()) {
                            if (member instanceof VariableTree field) {
                                fields.put(field.getName().toString(), type(field, imports));
                            }
                        }
                        super.visitClass(tree, annotation(tree.getModifiers(), imports));
                        fields = previous;
                        return null;
                    }

                    @Override
                    public Void visitMethod(MethodTree method, AnnotationTree classAnnotation) {
                        var methodAnnotation = annotation(method.getModifiers(), imports);
                        var effective = methodAnnotation == null ? classAnnotation : methodAnnotation;
                        if (effective == null || method.getBody() == null) return null;
                        var receivers = new HashMap<>(fields);
                        for (var param : method.getParameters()) receivers.put(param.getName().toString(), type(param, imports));
                        var shadowed = new java.util.HashSet<String>();
                        new DirectCalls() {
                            @Override public Void visitVariable(VariableTree tree, Void unused) {
                                shadowed.add(tree.getName().toString());
                                return super.visitVariable(tree, unused);
                            }
                        }.scan(method.getBody(), null);
                        new DirectCalls() {
                            @Override
                            public Void visitMethodInvocation(MethodInvocationTree call, Void unused) {
                                if (call.getMethodSelect() instanceof MemberSelectTree select) {
                                    String root = receiver(select.getExpression());
                                    String declared = select.getExpression().toString().startsWith("this.")
                                            ? fields.getOrDefault(root, "")
                                            : (shadowed.contains(root) ? "" : receivers.getOrDefault(root, ""));
                                    String methodName = select.getIdentifier().toString();
                                    int level = severity(declared, methodName, select.getExpression());
                                    if (level >= 0) {
                                        long from = unit.getLineMap().getLineNumber(positions.getStartPosition(unit, call));
                                        long to = unit.getLineMap().getLineNumber(positions.getEndPosition(unit, call) - 1);
                                        long annotationFrom = unit.getLineMap().getLineNumber(positions.getStartPosition(unit, effective));
                                        long annotationTo = unit.getLineMap().getLineNumber(positions.getEndPosition(unit, effective) - 1);
                                        String file = java.nio.file.Path.of(unit.getSourceFile().toUri()).getFileName().toString();
                                        System.out.printf("%s\t%d\t%d\t%d\t%d\t%d\t%s\t%s%n", file, level, from, to,
                                                annotationFrom, annotationTo, declared.isEmpty() ? "unresolved" : declared, methodName);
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

    private static String type(VariableTree field, List<String> imports) {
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
