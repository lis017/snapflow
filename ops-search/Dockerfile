FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /build
COPY pom.xml ./
COPY src ./src
RUN mvn -B --no-transfer-progress -DskipTests package

FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /build/target/ops-search-0.1.0-SNAPSHOT.jar /app/ops-search.jar
ENV SEARCH_BIND_ADDRESS=0.0.0.0
USER 10001:10001
EXPOSE 8090
ENTRYPOINT ["java", "-jar", "/app/ops-search.jar"]
